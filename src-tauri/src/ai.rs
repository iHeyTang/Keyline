use std::{collections::BTreeMap, fs, io, path::Path, sync::Mutex};

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, Url};

use crate::node_service::{NodeService, ServiceError};

const MAX_TEXT: usize = 8_000;
const LANGUAGES: &[&str] = &[
    "zh-CN", "zh-TW", "en", "ja", "ko", "fr", "de", "es", "it", "pt", "ru",
];
const SETTINGS_ERROR: &str = "无法读取或保存 AI 服务设置。";
const AGENT_SETTINGS_ERROR: &str = "无法读取或保存 Agent 设置。";
const CREDENTIAL_ERROR: &str = "无法访问系统凭据库，请确认已解锁并允许 Keyline 访问。";
const RUNTIME_ERROR: &str = "无法启动 AI 运行时，请重新安装 Keyline。";
const RESPONSE_ERROR: &str = "AI 运行时没有返回有效结果。";

static SETTINGS_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Provider {
    Openai,
    Anthropic,
    Google,
    Deepseek,
    Compatible,
}

impl Provider {
    fn account(self) -> &'static str {
        match self {
            Self::Openai => "openai",
            Self::Anthropic => "anthropic",
            Self::Google => "google",
            Self::Deepseek => "deepseek",
            Self::Compatible => "compatible",
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preferences {
    provider: Provider,
    model: String,
    base_url: String,
    primary_language: String,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAiPreferences {
    #[serde(flatten)]
    preferences: Preferences,
    // Older installations stored the Agent switch here. Keep it available until
    // the user saves Agent settings for DeepSeek.
    #[serde(default)]
    deepseek_web_search: bool,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            provider: Provider::Openai,
            model: "gpt-5.4-mini".into(),
            base_url: String::new(),
            primary_language: "zh-CN".into(),
        }
    }
}

fn normalize_model(model: &str) -> Result<Option<String>, String> {
    let model = model.trim();
    if model.len() > 256 || model.chars().any(char::is_control) {
        return Err("请输入有效的模型名称。".into());
    }
    Ok((!model.is_empty()).then(|| model.to_string()))
}

impl Preferences {
    fn validate(mut self) -> Result<Self, String> {
        self.model = normalize_model(&self.model)?.ok_or("请输入有效的模型名称。")?;
        if !LANGUAGES.contains(&self.primary_language.as_str()) {
            return Err("请选择受支持的主语言。".into());
        }
        if self.provider != Provider::Compatible {
            self.base_url.clear();
            return Ok(self);
        }
        let raw = self.base_url.trim();
        if raw.len() > 2048 {
            return Err("API 地址过长。".into());
        }
        let url = Url::parse(raw).map_err(|_| "请输入有效的 API 地址。")?;
        let loopback = match url.host_str() {
            Some("localhost" | "[::1]") => true,
            Some(host) => host
                .parse::<std::net::Ipv4Addr>()
                .is_ok_and(|ip| ip.is_loopback()),
            None => false,
        };
        if url.host().is_none()
            || !(url.scheme() == "https" || url.scheme() == "http" && loopback)
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("API 地址须使用 HTTPS。本机地址可以使用 HTTP。".into());
        }
        self.base_url = url.as_str().trim_end_matches('/').into();
        Ok(self)
    }

    fn credential_account(&self) -> String {
        if self.provider == Provider::Compatible {
            // Credential Manager compares target names case-insensitively, but a URL path can be case-sensitive.
            format!("compatible-{:x}", Sha256::digest(self.base_url.as_bytes()))
        } else {
            self.provider.account().into()
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSettings {
    #[serde(flatten)]
    preferences: Preferences,
    has_api_key: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSettingsInput {
    #[serde(flatten)]
    preferences: Preferences,
    api_key: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentGatewayPreferences {
    model: Option<String>,
    #[serde(default)]
    deepseek_web_search: bool,
}

impl AgentGatewayPreferences {
    fn validate(mut self, provider: Provider) -> Result<Self, String> {
        self.model = normalize_model(self.model.as_deref().unwrap_or_default())?;
        self.deepseek_web_search &= provider == Provider::Deepseek;
        Ok(self)
    }
}

type AgentPreferences = BTreeMap<String, AgentGatewayPreferences>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSettings {
    gateway_id: String,
    provider: Provider,
    default_model: String,
    #[serde(flatten)]
    selection: AgentGatewayPreferences,
}

impl AgentSettings {
    fn effective_model(&self) -> &str {
        self.selection
            .model
            .as_deref()
            .unwrap_or(&self.default_model)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSettingsInput {
    gateway_id: String,
    #[serde(flatten)]
    selection: AgentGatewayPreferences,
}

fn resolve_agent_settings(
    shared: &StoredAiPreferences,
    agent: &AgentPreferences,
) -> Result<AgentSettings, String> {
    let preferences = &shared.preferences;
    let gateway_id = preferences.credential_account();
    let selection = agent
        .get(&gateway_id)
        .cloned()
        .unwrap_or(AgentGatewayPreferences {
            model: None,
            deepseek_web_search: shared.deepseek_web_search,
        });
    Ok(AgentSettings {
        gateway_id,
        provider: preferences.provider,
        default_model: preferences.model.clone(),
        selection: selection.validate(preferences.provider)?,
    })
}

fn update_agent_preferences(
    shared: &StoredAiPreferences,
    agent: &mut AgentPreferences,
    input: AgentSettingsInput,
) -> Result<AgentSettings, String> {
    let preferences = &shared.preferences;
    let gateway_id = preferences.credential_account();
    if input.gateway_id != gateway_id {
        return Err("AI 服务已更改，请重新读取 Agent 设置。".into());
    }
    let selection = input.selection.validate(preferences.provider)?;
    agent.insert(gateway_id.clone(), selection.clone());
    Ok(AgentSettings {
        gateway_id,
        provider: preferences.provider,
        default_model: preferences.model.clone(),
        selection,
    })
}

fn credential_service(app: &AppHandle) -> String {
    format!("{}.ai", app.config().identifier)
}

fn preferences_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|_| SETTINGS_ERROR)?
        .join("ai-settings.json"))
}

fn agent_preferences_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|_| AGENT_SETTINGS_ERROR)?
        .join("agent-settings.json"))
}

fn read_settings<T: Default + DeserializeOwned>(
    path: &Path,
    error_message: &str,
) -> Result<T, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| error_message.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(T::default()),
        Err(_) => Err(error_message.into()),
    }
}

fn read_preferences(path: &Path) -> Result<StoredAiPreferences, String> {
    let mut stored: StoredAiPreferences = read_settings(path, SETTINGS_ERROR)?;
    stored.preferences = stored.preferences.validate()?;
    Ok(stored)
}

fn replace_shared_preferences(path: &Path, preferences: Preferences) -> StoredAiPreferences {
    let previous: StoredAiPreferences = read_settings(path, SETTINGS_ERROR).unwrap_or_default();
    StoredAiPreferences {
        preferences,
        deepseek_web_search: previous.deepseek_web_search,
    }
}

fn prepare_preferences<T: Serialize>(
    path: &Path,
    settings: &T,
    error_message: &str,
) -> Result<tempfile::NamedTempFile, String> {
    let directory = path.parent().ok_or(error_message)?;
    fs::create_dir_all(directory).map_err(|_| error_message)?;
    let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|_| error_message)?;
    serde_json::to_writer(&mut file, settings).map_err(|_| error_message)?;
    file.as_file().sync_all().map_err(|_| error_message)?;
    Ok(file)
}

#[cfg(target_os = "macos")]
mod credentials {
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
mod credentials {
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
        // CredReadW allocates the credential and its byte buffer as one block.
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
        // CredWriteW consumes the input synchronously and does not retain our pointers.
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
        saved.then_some(()).ok_or_else(|| CREDENTIAL_ERROR.into())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod credentials {
    pub fn get(_: &str, _: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    pub fn set(_: &str, _: &str, _: Option<&str>) -> Result<(), String> {
        Err("当前平台暂不支持保存 AI 密钥。".into())
    }
}

#[tauri::command]
pub fn ai_primary_language(app: AppHandle) -> Result<String, String> {
    Ok(read_preferences(&preferences_path(&app)?)?
        .preferences
        .primary_language)
}

#[tauri::command]
pub async fn ai_settings(app: AppHandle) -> Result<AiSettings, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = SETTINGS_LOCK.lock().map_err(|_| SETTINGS_ERROR)?;
        let preferences = read_preferences(&preferences_path(&app)?)?.preferences;
        let has_api_key =
            credentials::get(&credential_service(&app), &preferences.credential_account())?
                .is_some();
        Ok(AiSettings {
            preferences,
            has_api_key,
        })
    })
    .await
    .map_err(|_| SETTINGS_ERROR)?
}

#[tauri::command]
pub async fn save_ai_settings(
    app: AppHandle,
    settings: AiSettingsInput,
) -> Result<AiSettings, String> {
    let app_for_save = app.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || {
        let preferences = settings.preferences.validate()?;
        let replacement_key = settings.api_key.as_deref().map(str::trim);
        if replacement_key.is_some_and(|key| key.len() > 2048 || key.chars().any(char::is_control))
        {
            return Err("API 密钥格式无效。".into());
        }
        let _guard = SETTINGS_LOCK.lock().map_err(|_| SETTINGS_ERROR)?;
        let path = preferences_path(&app_for_save)?;
        let service = credential_service(&app_for_save);
        let account = preferences.credential_account();
        let previous_key = credentials::get(&service, &account)?;
        let stored = replace_shared_preferences(&path, preferences);
        let prepared = prepare_preferences(&path, &stored, SETTINGS_ERROR)?;
        let mut has_api_key = previous_key.is_some();
        if let Some(key) = replacement_key {
            let key = (!key.is_empty()).then_some(key);
            credentials::set(&service, &account, key)?;
            has_api_key = key.is_some();
        }
        if prepared.persist(path).is_err() {
            if replacement_key.is_some() {
                credentials::set(&service, &account, previous_key.as_deref())?;
            }
            return Err(SETTINGS_ERROR.into());
        }
        Ok::<_, String>(AiSettings {
            preferences: stored.preferences,
            has_api_key,
        })
    })
    .await
    .map_err(|_| SETTINGS_ERROR)??;
    let _ = app.emit("ai-config-changed", ());
    Ok(saved)
}

#[tauri::command]
pub async fn agent_settings(app: AppHandle) -> Result<AgentSettings, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = SETTINGS_LOCK.lock().map_err(|_| AGENT_SETTINGS_ERROR)?;
        let shared = read_preferences(&preferences_path(&app)?)?;
        let agent = read_settings(&agent_preferences_path(&app)?, AGENT_SETTINGS_ERROR)?;
        resolve_agent_settings(&shared, &agent)
    })
    .await
    .map_err(|_| AGENT_SETTINGS_ERROR)?
}

#[tauri::command]
pub async fn save_agent_settings(
    app: AppHandle,
    settings: AgentSettingsInput,
) -> Result<AgentSettings, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = SETTINGS_LOCK.lock().map_err(|_| AGENT_SETTINGS_ERROR)?;
        let shared = read_preferences(&preferences_path(&app)?)?;
        let path = agent_preferences_path(&app)?;
        let mut agent = read_settings(&path, AGENT_SETTINGS_ERROR)?;
        let saved = update_agent_preferences(&shared, &mut agent, settings)?;
        prepare_preferences(&path, &agent, AGENT_SETTINGS_ERROR)?
            .persist(path)
            .map_err(|_| AGENT_SETTINGS_ERROR)?;
        Ok(saved)
    })
    .await
    .map_err(|_| AGENT_SETTINGS_ERROR)?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GenerateTextRequest<'a> {
    provider: Provider,
    model: &'a str,
    base_url: &'a str,
    api_key: Option<&'a str>,
    system: &'a str,
    prompt: &'a str,
}

#[derive(Deserialize)]
struct GenerateTextResponse {
    text: Option<String>,
    error: Option<String>,
}

fn execute_worker(app: &AppHandle, input: &GenerateTextRequest<'_>) -> Result<String, String> {
    let response: GenerateTextResponse = app
        .state::<NodeService>()
        .call(app, "ai.generateText", input)
        .map_err(|error| match error {
            ServiceError::Busy => "AI 正在处理其他请求，请稍后重试。",
            ServiceError::Start | ServiceError::Closed => RUNTIME_ERROR,
            ServiceError::Timeout => "AI 请求超时，请重试。",
            ServiceError::RequestTooLarge => "AI 请求过长，请缩短输入内容。",
            ServiceError::Protocol => RESPONSE_ERROR,
        })?;
    match (response.text, response.error.as_deref()) {
        (Some(text), None) if !text.trim().is_empty() => Ok(text),
        (_, Some("timeout")) => Err("AI 请求超时，请重试。".into()),
        (_, Some("authentication")) => Err("AI 服务拒绝了请求，请检查 API 密钥。".into()),
        (_, Some("quota")) => Err("AI 服务已限流或额度不足，请稍后再试。".into()),
        (_, Some("model")) => Err("AI 模型不可用，请检查模型名称和 API 地址。".into()),
        (_, Some("request")) => Err("AI 服务拒绝了请求，请检查模型设置。".into()),
        (_, Some("network")) => Err("无法连接 AI 服务，请检查网络和服务设置。".into()),
        _ => Err(RESPONSE_ERROR.into()),
    }
}

pub(crate) struct TextGenerationConfig(Preferences);

impl TextGenerationConfig {
    pub(crate) fn cache_signature(&self) -> String {
        let mut hash = Sha256::new();
        for value in [
            self.0.provider.account(),
            self.0.model.as_str(),
            self.0.base_url.as_str(),
        ] {
            hash.update((value.len() as u64).to_le_bytes());
            hash.update(value.as_bytes());
        }
        format!("{:x}", hash.finalize())
    }
}

pub(crate) fn text_generation_config(app: &AppHandle) -> Result<TextGenerationConfig, String> {
    let _guard = SETTINGS_LOCK.lock().map_err(|_| SETTINGS_ERROR)?;
    Ok(TextGenerationConfig(
        read_preferences(&preferences_path(app)?)?.preferences,
    ))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentConnection {
    provider: Provider,
    model: String,
    base_url: String,
    api_key: Option<String>,
    primary_language: String,
    deepseek_web_search: bool,
}

fn read_api_key(app: &AppHandle, preferences: &Preferences) -> Result<Option<String>, String> {
    let key = credentials::get(&credential_service(app), &preferences.credential_account())?;
    if key.is_none() && preferences.provider != Provider::Compatible {
        return Err("请先在 AI 服务中填写 API 密钥。".into());
    }
    Ok(key)
}

pub(crate) fn agent_connection(app: &AppHandle) -> Result<AgentConnection, String> {
    let _guard = SETTINGS_LOCK.lock().map_err(|_| SETTINGS_ERROR)?;
    let shared = read_preferences(&preferences_path(app)?)?;
    let agent = read_settings(&agent_preferences_path(app)?, AGENT_SETTINGS_ERROR)?;
    let settings = resolve_agent_settings(&shared, &agent)?;
    let preferences = shared.preferences;
    let api_key = read_api_key(app, &preferences)?;
    Ok(AgentConnection {
        provider: preferences.provider,
        model: settings.effective_model().into(),
        base_url: preferences.base_url,
        api_key,
        primary_language: preferences.primary_language,
        deepseek_web_search: settings.selection.deepseek_web_search,
    })
}

fn checked_prompt(prompt: &str) -> Result<&str, String> {
    let prompt = prompt.trim();
    if prompt.is_empty() || prompt.encode_utf16().take(MAX_TEXT + 1).count() > MAX_TEXT {
        return Err("请输入 1 至 8000 个字符。".into());
    }
    Ok(prompt)
}

pub(crate) async fn generate_text_with_config(
    app: AppHandle,
    system: String,
    prompt: String,
    config: TextGenerationConfig,
) -> Result<String, String> {
    let prompt = checked_prompt(&prompt)?;
    if system.encode_utf16().count() > MAX_TEXT {
        return Err("AI 扩展给出的系统提示过长。".into());
    }
    let prompt = prompt.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let (preferences, key) = {
            let _guard = SETTINGS_LOCK.lock().map_err(|_| SETTINGS_ERROR)?;
            let preferences = config.0;
            let key = read_api_key(&app, &preferences)?;
            (preferences, key)
        };
        execute_worker(
            &app,
            &GenerateTextRequest {
                provider: preferences.provider,
                model: &preferences.model,
                base_url: &preferences.base_url,
                api_key: key.as_deref(),
                system: &system,
                prompt: &prompt,
            },
        )
    })
    .await
    .map_err(|_| RESPONSE_ERROR)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_deepseek_search_survives_saving_shared_ai_settings() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("ai-settings.json");
        let mut legacy = serde_json::json!({
            "provider": "deepseek",
            "model": "deepseek-flash",
            "baseUrl": "",
            "primaryLanguage": "zh-CN"
        });
        let mut agent = AgentPreferences::default();
        fs::write(&path, legacy.to_string()).unwrap();
        let shared = read_preferences(&path).unwrap();
        assert!(
            !resolve_agent_settings(&shared, &agent)
                .unwrap()
                .selection
                .deepseek_web_search
        );

        legacy["deepseekWebSearch"] = serde_json::json!(true);
        fs::write(&path, legacy.to_string()).unwrap();
        let mut replacement = read_preferences(&path).unwrap().preferences;
        replacement.primary_language = "en".into();
        let stored = replace_shared_preferences(&path, replacement);
        prepare_preferences(&path, &stored, SETTINGS_ERROR)
            .unwrap()
            .persist(&path)
            .unwrap();

        let shared = read_preferences(&path).unwrap();
        assert_eq!(shared.preferences.primary_language, "en");
        let inherited = resolve_agent_settings(&shared, &agent).unwrap();
        assert!(inherited.selection.deepseek_web_search);
        let input = AgentSettingsInput {
            gateway_id: inherited.gateway_id,
            selection: AgentGatewayPreferences {
                model: None,
                deepseek_web_search: false,
            },
        };
        update_agent_preferences(&shared, &mut agent, input).unwrap();
        assert!(
            !resolve_agent_settings(&shared, &agent)
                .unwrap()
                .selection
                .deepseek_web_search
        );
        let ai = AiSettings {
            preferences: shared.preferences,
            has_api_key: true,
        };
        assert!(serde_json::to_value(ai)
            .unwrap()
            .get("deepseekWebSearch")
            .is_none());
    }

    #[test]
    fn model_override_is_scoped_to_the_gateway() {
        let mut shared = StoredAiPreferences {
            preferences: Preferences {
                provider: Provider::Compatible,
                base_url: "https://gateway.example/v1/".into(),
                model: "shared-model".into(),
                ..Preferences::default()
            }
            .validate()
            .unwrap(),
            deepseek_web_search: false,
        };
        let mut agent = AgentPreferences::default();
        let defaults = resolve_agent_settings(&shared, &agent).unwrap();
        assert!(defaults.selection.model.is_none());
        assert_eq!(defaults.effective_model(), "shared-model");
        let gateway_id = defaults.gateway_id;
        let input = AgentSettingsInput {
            gateway_id: gateway_id.clone(),
            selection: AgentGatewayPreferences {
                model: Some("  agent-model  ".into()),
                deepseek_web_search: true,
            },
        };
        let overridden = update_agent_preferences(&shared, &mut agent, input).unwrap();
        assert_eq!(overridden.effective_model(), "agent-model");
        assert!(!overridden.selection.deepseek_web_search);
        assert_eq!(shared.preferences.model, "shared-model");

        shared.preferences.model = "new-default".into();
        assert_eq!(
            resolve_agent_settings(&shared, &agent)
                .unwrap()
                .effective_model(),
            "agent-model"
        );
        let previous_endpoint = std::mem::replace(
            &mut shared.preferences.base_url,
            "https://other.example/v1".into(),
        );
        let alternate = resolve_agent_settings(&shared, &agent).unwrap();
        assert_ne!(alternate.gateway_id, gateway_id);
        assert_eq!(alternate.effective_model(), "new-default");
        let stale = AgentSettingsInput {
            gateway_id: gateway_id.clone(),
            selection: AgentGatewayPreferences {
                model: None,
                deepseek_web_search: false,
            },
        };
        assert!(update_agent_preferences(&shared, &mut agent, stale).is_err());
        assert_eq!(agent.len(), 1);

        shared.preferences.base_url = previous_endpoint;
        assert_eq!(
            resolve_agent_settings(&shared, &agent)
                .unwrap()
                .effective_model(),
            "agent-model"
        );
        let clear = AgentSettingsInput {
            gateway_id,
            selection: AgentGatewayPreferences {
                model: Some("   ".into()),
                deepseek_web_search: false,
            },
        };
        let cleared = update_agent_preferences(&shared, &mut agent, clear).unwrap();
        assert!(cleared.selection.model.is_none());
        assert_eq!(cleared.effective_model(), "new-default");
    }

    #[test]
    fn invalid_agent_models_do_not_replace_preferences() {
        let shared = StoredAiPreferences::default();
        let mut agent = AgentPreferences::default();
        for model in ["invalid\nmodel".to_string(), "a".repeat(257)] {
            let input = AgentSettingsInput {
                gateway_id: shared.preferences.credential_account(),
                selection: AgentGatewayPreferences {
                    model: Some(model),
                    deepseek_web_search: false,
                },
            };
            assert!(update_agent_preferences(&shared, &mut agent, input).is_err());
            assert!(agent.is_empty());
        }
    }

    #[test]
    fn agent_settings_use_the_frontend_contract() {
        let shared = StoredAiPreferences::default();
        let mut agent = AgentPreferences::default();
        let input = serde_json::from_value(serde_json::json!({
            "gatewayId": "openai",
            "model": "agent-model",
            "deepseekWebSearch": false
        }))
        .unwrap();
        let saved = update_agent_preferences(&shared, &mut agent, input).unwrap();
        assert_eq!(
            serde_json::to_value(saved).unwrap(),
            serde_json::json!({
                "gatewayId": "openai",
                "provider": "openai",
                "defaultModel": shared.preferences.model,
                "model": "agent-model",
                "deepseekWebSearch": false
            })
        );
    }
}
