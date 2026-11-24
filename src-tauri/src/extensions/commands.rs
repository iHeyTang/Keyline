use std::{
    collections::{BTreeMap, BTreeSet},
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command as ProcessCommand, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{path::BaseDirectory, AppHandle, Manager, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

use super::{
    custom_views, enabled, friendly, hosts,
    packages::{self, Capability, PackageManifest},
    read_enablement, ExtensionStore,
};

const POLL_INTERVAL: Duration = Duration::from_millis(20);
const TOOL_TIME: Duration = Duration::from_secs(5);
const INPUT_LIMIT: usize = 65_536;
const OUTPUT_LIMIT: u64 = 512 * 1024;
const STOPPED: &str = "Agent 已停止工具调用。";

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Declaration {
    version: u32,
    pub(super) commands: Vec<ExtensionCommand>,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct LegacyDeclaration {
    version: u32,
    pub(super) tools: Vec<ExtensionCommand>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ExtensionCommand {
    id: String,
    label: String,
    description: String,
    pub(super) entry: String,
    parameters: Parameters,
    side_effect: SideEffect,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
enum SideEffect {
    #[serde(rename = "none")]
    None,
    #[serde(rename = "clipboard.writeText")]
    ClipboardWriteText,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Parameters {
    #[serde(rename = "type")]
    kind: ObjectType,
    properties: BTreeMap<String, Parameter>,
    required: Vec<String>,
    additional_properties: bool,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum ObjectType {
    Object,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Parameter {
    #[serde(rename = "type")]
    kind: ParameterType,
    description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_length: Option<usize>,
    #[serde(rename = "enum", skip_serializing_if = "Option::is_none")]
    choices: Option<Vec<String>>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum ParameterType {
    String,
    Number,
    Integer,
    Boolean,
}

impl Declaration {
    pub(super) fn validate(&self, manifest: &PackageManifest) -> Result<(), String> {
        validate_declaration(self.version, &self.commands, manifest, valid_command_id)
    }
}

impl LegacyDeclaration {
    pub(super) fn validate(&self, manifest: &PackageManifest) -> Result<(), String> {
        if !manifest.has_capability(Capability::AgentTools) {
            return Err("旧版 Agent 工具缺少 agent.tools 能力。".into());
        }
        validate_declaration(self.version, &self.tools, manifest, |id| {
            valid_symbol(id, 20)
        })
    }
}

fn validate_declaration(
    version: u32,
    commands: &[ExtensionCommand],
    manifest: &PackageManifest,
    valid_id: impl Fn(&str) -> bool,
) -> Result<(), String> {
    if version != 1 || commands.is_empty() || commands.len() > 8 {
        return Err("扩展命令需要使用版本 1，且须包含 1 至 8 个命令。".into());
    }
    let mut ids = BTreeSet::new();
    for command in commands {
        if !valid_id(&command.id)
            || !ids.insert(&command.id)
            || !valid_text(&command.label, 80)
            || !valid_text(&command.description, 512)
            || !custom_views::matcher_path(&command.entry)
            || !command.parameters.is_valid()
        {
            return Err("扩展命令的 ID、入口或参数无效。".into());
        }
        if command.side_effect == SideEffect::ClipboardWriteText
            && !manifest.has_capability(Capability::ClipboardWriteText)
        {
            return Err("剪贴板命令需要扩展声明 clipboard.writeText 能力。".into());
        }
    }
    Ok(())
}

impl Parameters {
    fn is_valid(&self) -> bool {
        let required = self.required.iter().collect::<BTreeSet<_>>();
        !self.additional_properties
            && self.properties.len() <= 16
            && required.len() == self.required.len()
            && required
                .iter()
                .all(|name| self.properties.contains_key(*name))
            && self
                .properties
                .iter()
                .all(|(name, parameter)| valid_symbol(name, 32) && parameter.is_valid())
    }

    fn validate_arguments(&self, value: &Value) -> Result<(), String> {
        if serde_json::to_vec(value).map_err(friendly)?.len() > INPUT_LIMIT {
            return Err("扩展工具参数过大。".into());
        }
        let value = value.as_object().ok_or("扩展工具参数必须是对象。")?;
        for name in &self.required {
            if !value.contains_key(name) {
                return Err(format!("扩展工具缺少参数 {name}。"));
            }
        }
        for (name, input) in value {
            if !self
                .properties
                .get(name)
                .is_some_and(|field| field.matches(input))
            {
                return Err("扩展工具收到了未声明的参数或无效的参数值。".into());
            }
        }
        Ok(())
    }
}

impl Parameter {
    fn is_valid(&self) -> bool {
        valid_text(&self.description, 256)
            && self.max_length.is_none_or(|len| {
                self.kind == ParameterType::String && len > 0 && len <= INPUT_LIMIT
            })
            && self.choices.as_ref().is_none_or(|choices| {
                self.kind == ParameterType::String
                    && !choices.is_empty()
                    && choices.len() <= 16
                    && choices.iter().collect::<BTreeSet<_>>().len() == choices.len()
                    && choices
                        .iter()
                        .all(|choice| valid_text(choice, self.max_length.unwrap_or(128).min(128)))
            })
    }

    fn matches(&self, value: &Value) -> bool {
        match self.kind {
            ParameterType::String => value.as_str().is_some_and(|input| {
                self.max_length
                    .is_none_or(|len| input.chars().count() <= len)
                    && self
                        .choices
                        .as_ref()
                        .is_none_or(|choices| choices.iter().any(|choice| choice == input))
            }),
            ParameterType::Number => value.is_number(),
            ParameterType::Integer => value.as_number().is_some_and(|number| {
                number.is_i64()
                    || number.is_u64()
                    || number.as_f64().is_some_and(|number| number.fract() == 0.0)
            }),
            ParameterType::Boolean => value.is_boolean(),
        }
    }
}

fn valid_symbol(value: &str, limit: usize) -> bool {
    value.len() <= limit
        && value.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphabetic() || byte.is_ascii_digit() || byte == b'_')
}

fn valid_command_id(id: &str) -> bool {
    valid_symbol(id, 32) && !id.bytes().any(|byte| byte.is_ascii_uppercase())
}

fn valid_text(value: &str, limit: usize) -> bool {
    !value.trim().is_empty()
        && value.chars().count() <= limit
        && !value.chars().any(char::is_control)
}

fn tool_name(extension: &str, id: &str) -> String {
    const MAX_TOOL_NAME: usize = 64;
    const HASH_LENGTH: usize = 12;
    let prefix_length = (MAX_TOOL_NAME - "ext_".len() - 2 - id.len() - HASH_LENGTH).min(22);
    let prefix = extension
        .chars()
        .take(prefix_length)
        .map(|ch| if matches!(ch, '.' | '-') { '_' } else { ch })
        .collect::<String>();
    let hash = format!("{:x}", Sha256::digest(extension.as_bytes()));
    format!("ext_{prefix}_{id}_{}", &hash[..HASH_LENGTH])
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Descriptor {
    name: String,
    label: String,
    description: String,
    parameters: Parameters,
    side_effect: &'static str,
}

struct RegisteredCommand {
    id: String,
    extension: String,
    assets: PathBuf,
    name: String,
    command: ExtensionCommand,
    legacy_agent_entry: bool,
}

fn registry(app: &AppHandle) -> Result<Vec<RegisteredCommand>, String> {
    let enablement = read_enablement(app)?;
    let mut result = Vec::new();
    for (assets, mut manifest) in packages::installed_manifests(app)? {
        if !enabled(&enablement, &manifest.id) {
            continue;
        }
        let (commands, legacy_agent_entry) = if let Some(declaration) = manifest.commands.take() {
            (declaration.commands, false)
        } else if let Some(declaration) = manifest.agent_tools.take() {
            (declaration.tools, true)
        } else {
            continue;
        };
        for command in commands {
            result.push(RegisteredCommand {
                id: manifest.id.clone(),
                extension: manifest.title.clone(),
                assets: assets.clone(),
                name: tool_name(&manifest.id, &command.id),
                command,
                legacy_agent_entry,
            });
        }
    }
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Call {
    name: String,
    arguments: Value,
    #[serde(default, rename = "runId")]
    _run_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SandboxInput<'a> {
    source: &'a str,
    arguments: &'a Value,
    legacy_agent_entry: bool,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SandboxReply {
    Result { result: ToolResult },
    Error { error: String },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ToolResult {
    output: Value,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    artifacts: Vec<Artifact>,
    #[serde(default, skip_serializing)]
    clipboard_text: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Artifact {
    name: String,
    mime_type: String,
    text: String,
}

impl ToolResult {
    fn validate(&self, effect: SideEffect) -> Result<(), String> {
        if self.artifacts.len() > 4
            || self.artifacts.iter().any(|artifact| {
                !valid_text(&artifact.name, 100)
                    || artifact.name.contains(['/', '\\'])
                    || matches!(artifact.name.as_str(), "." | "..")
                    || !matches!(
                        artifact.mime_type.as_str(),
                        "application/json" | "text/plain" | "text/csv" | "text/markdown"
                    )
            })
            || match effect {
                SideEffect::None => self.clipboard_text.is_some(),
                SideEffect::ClipboardWriteText => self
                    .clipboard_text
                    .as_ref()
                    .is_none_or(|text| text.is_empty() || text.len() > 8_192),
            }
        {
            return Err("扩展工具返回了无效的文件或副作用请求。".into());
        }
        Ok(())
    }
}

pub(crate) fn dispatch(
    app: &AppHandle,
    method: &str,
    args: Value,
    cancelled: impl Fn() -> bool,
) -> Result<Value, String> {
    dispatch_with_effect(app, method, args, cancelled, |_| {
        Err("当前 Agent 会话无法确认系统操作。".into())
    })
}

pub(crate) fn dispatch_with_effect(
    app: &AppHandle,
    method: &str,
    args: Value,
    cancelled: impl Fn() -> bool,
    commit: impl FnOnce(&dyn Fn() -> Result<(), String>) -> Result<(), String>,
) -> Result<Value, String> {
    if cancelled() {
        return Err(STOPPED.into());
    }
    if method == "tool.list" {
        let store = app.state::<ExtensionStore>();
        let _guard = store.0.lock().map_err(friendly)?;
        let tools = registry(app)?
            .into_iter()
            .map(|entry| Descriptor {
                name: entry.name,
                label: entry.command.label,
                description: entry.command.description,
                parameters: entry.command.parameters,
                side_effect: match entry.command.side_effect {
                    SideEffect::None => "read",
                    SideEffect::ClipboardWriteText => "write",
                },
            })
            .collect::<Vec<_>>();
        return serde_json::to_value(tools).map_err(friendly);
    }
    if method != "tool.call" {
        return Err("未知的 Agent 工具操作。".into());
    }
    let call: Call = serde_json::from_value(args).map_err(friendly)?;
    let parent = app.get_webview_window("launcher").ok_or("主窗口不可用。")?;
    execute_command(
        &parent,
        &call.arguments,
        |entry| entry.name == call.name,
        cancelled,
        commit,
    )
}

#[tauri::command]
pub async fn extension_run_command(
    window: WebviewWindow,
    extension_id: String,
    command_id: String,
    arguments: Value,
) -> Result<Value, String> {
    if !custom_views::allowed_window(window.label()) {
        return Err("当前窗口无法运行扩展命令。".into());
    }
    if !packages::valid_id(&extension_id) || !valid_command_id(&command_id) {
        return Err("扩展命令标识无效。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        execute_command(
            &window,
            &arguments,
            |entry| {
                !entry.legacy_agent_entry
                    && entry.id == extension_id
                    && entry.command.id == command_id
            },
            || false,
            |action| action(),
        )
    })
    .await
    .map_err(friendly)?
}

fn execute_command(
    parent: &WebviewWindow,
    arguments: &Value,
    matches_command: impl FnMut(&RegisteredCommand) -> bool,
    cancelled: impl Fn() -> bool,
    commit: impl FnOnce(&dyn Fn() -> Result<(), String>) -> Result<(), String>,
) -> Result<Value, String> {
    let app = parent.app_handle();
    let store = app.state::<ExtensionStore>();
    let guard = store.0.lock().map_err(friendly)?;
    let entry = registry(app)?
        .into_iter()
        .find(matches_command)
        .ok_or("扩展命令已停用、已移除或未授权。")?;
    entry.command.parameters.validate_arguments(arguments)?;
    let source = if entry.id == hosts::ID {
        custom_views::read_hosts_command(&entry.command.entry)?
    } else {
        custom_views::read_command(&entry.assets, &entry.command.entry)?
    };
    drop(guard);

    let runner = app
        .path()
        .resolve(
            "raycast-runtime/extension-command-runner.mjs",
            BaseDirectory::Resource,
        )
        .map_err(friendly)?;
    let node = std::env::current_exe()
        .map_err(friendly)?
        .with_file_name(format!("keyline-node{}", std::env::consts::EXE_SUFFIX));
    let result = run_sandbox(
        &node,
        &runner,
        SandboxInput {
            source: &source,
            arguments,
            legacy_agent_entry: entry.legacy_agent_entry,
        },
        &cancelled,
    )?;
    result.validate(entry.command.side_effect)?;

    {
        let _guard = store.0.lock().map_err(friendly)?;
        check_installation(app, &entry)?;
    }
    if cancelled() {
        return Err(STOPPED.into());
    }
    if let Some(text) = &result.clipboard_text {
        confirm_clipboard(parent, &entry, text, &cancelled, commit)?;
    }
    serde_json::to_value(result).map_err(friendly)
}

fn check_installation(app: &AppHandle, called: &RegisteredCommand) -> Result<(), String> {
    let installed = registry(app)?.into_iter().any(|current| {
        current.id == called.id
            && current.assets == called.assets
            && current.command == called.command
            && current.legacy_agent_entry == called.legacy_agent_entry
    });
    installed
        .then_some(())
        .ok_or_else(|| "扩展工具的权限或安装已变更。".into())
}

fn run_sandbox(
    node: &Path,
    runner: &Path,
    input: SandboxInput<'_>,
    cancelled: &impl Fn() -> bool,
) -> Result<ToolResult, String> {
    if cancelled() {
        return Err(STOPPED.into());
    }
    let input = serde_json::to_vec(&input).map_err(friendly)?;
    let mut command = ProcessCommand::new(node);
    command
        .env_clear()
        .args(["--permission", "--max-old-space-size=64"])
        .arg(format!("--allow-fs-read={}", runner.display()))
        .arg(runner)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        if let Some(system_root) = std::env::var_os("SystemRoot") {
            command.env("SystemRoot", system_root);
        }
    }
    let mut child = command.spawn().map_err(|_| "无法启动扩展工具。")?;
    let mut stdin = child.stdin.take().expect("piped child stdin");
    let stdout = child.stdout.take().expect("piped child stdout");
    let writer = thread::spawn(move || stdin.write_all(&input));
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.take(OUTPUT_LIMIT + 1).read_to_end(&mut bytes)?;
        Ok::<_, std::io::Error>(bytes)
    });
    let deadline = Instant::now() + TOOL_TIME;
    let exited = loop {
        if cancelled() {
            break Err(STOPPED);
        }
        if Instant::now() >= deadline {
            break Err("扩展工具执行超时。");
        }
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break Ok(()),
            Ok(Some(_)) | Err(_) => break Err("扩展工具执行失败。"),
            Ok(None) => thread::sleep(POLL_INTERVAL),
        }
    };
    if exited.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    let written = writer.join().ok();
    let output = reader.join().ok();
    exited?;
    written
        .and_then(Result::ok)
        .ok_or("无法向扩展工具传递参数。")?;
    let output = output
        .and_then(Result::ok)
        .ok_or("无法读取扩展工具返回的数据。")?;
    if output.len() as u64 > OUTPUT_LIMIT {
        return Err("扩展工具输出过大。".into());
    }
    match serde_json::from_slice(&output).map_err(|_| "扩展工具返回的数据无效。")? {
        SandboxReply::Result { result } => Ok(result),
        SandboxReply::Error { error } => Err(error),
    }
}

fn confirm_clipboard(
    parent: &WebviewWindow,
    entry: &RegisteredCommand,
    text: &str,
    cancelled: &impl Fn() -> bool,
    commit: impl FnOnce(&dyn Fn() -> Result<(), String>) -> Result<(), String>,
) -> Result<(), String> {
    if cancelled() {
        return Err(STOPPED.into());
    }
    let app = parent.app_handle();
    let dialogs = app.state::<super::files::FileSaveState>();
    let slot = super::files::window_slot(parent.label()).ok_or("主窗口不可用。")?;
    let _dialog = dialogs.begin(slot)?;
    let (sender, answer) = mpsc::sync_channel(1);
    // The clipboard operation is brokered by the host and only receives confirmed text.
    app.dialog()
        .message(format!(
            "{} 请求将以下文字写入剪贴板。\n\n{}",
            entry.extension, text
        ))
        .title("允许写入剪贴板？")
        .parent(parent)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "写入".into(),
            "取消".into(),
        ))
        .show(move |allowed| {
            let _ = sender.send(allowed);
        });
    while !cancelled() {
        match answer.recv_timeout(POLL_INTERVAL) {
            Ok(true) => {
                let store = app.state::<ExtensionStore>();
                let _guard = store.0.lock().map_err(friendly)?;
                check_installation(app, entry)?;
                return commit(&|| app.clipboard().write_text(text).map_err(friendly));
            }
            Ok(false) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err("用户取消了剪贴板操作。".into());
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
    Err(STOPPED.into())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn accepts_sdk_command_ids_and_keeps_provider_names_within_the_limit() {
        let id = "calculate_".to_owned() + &"a".repeat(22);
        assert!(valid_command_id(&id));
        assert!(!valid_command_id(&(id.clone() + "a")));
        assert!(!valid_command_id("calculateValue"));
        assert!(valid_command_id("calculate_2"));
        let name = tool_name("keyline.example-long-extension", &id);
        assert_eq!(name.len(), 64);
        assert!(name.contains(&id));
        assert_ne!(name, tool_name("keyline.example-long-example", &id));
        assert!(tool_name("keyline.json-viewer", "transform_json")
            .starts_with("ext_keyline_json_viewer_transform_json_"));
    }

    #[test]
    fn only_passes_arguments_declared_by_the_validated_schema() {
        let schema: Parameters = serde_json::from_value(json!({
            "type": "object",
            "properties": {
                "content": { "type": "string", "description": "Text", "maxLength": 3 },
                "mode": { "type": "string", "description": "Mode", "enum": ["one", "two"] },
                "count": { "type": "integer", "description": "Count" }
            },
            "required": ["content"],
            "additionalProperties": false,
        }))
        .unwrap();
        assert!(schema.is_valid());
        assert!(schema
            .validate_arguments(&json!({"content":"日🌗本","mode":"one","count": 2}))
            .is_ok());
        for value in [
            json!({}),
            json!({"content":"文字太长"}),
            json!({"content":"x","mode":"three"}),
            json!({"content":"x","count":1.3}),
            json!({"content":"x","undeclared":true}),
        ] {
            assert!(schema.validate_arguments(&value).is_err(), "{value}");
        }
    }

    #[test]
    fn validates_and_keeps_effect_requests_inside_the_native_host() {
        let result: ToolResult = serde_json::from_value(json!({
            "output": { "done": true },
            "clipboardText": "user confirms this text",
            "artifacts": [
                { "name": "output.json", "mimeType": "application/json", "text": "{}" }
            ],
        }))
        .unwrap();
        assert!(result.validate(SideEffect::None).is_err());
        assert!(result.validate(SideEffect::ClipboardWriteText).is_ok());
        assert!(serde_json::to_value(result)
            .unwrap()
            .get("clipboardText")
            .is_none());

        let result: ToolResult = serde_json::from_value(json!({
            "output": null,
            "artifacts": [{ "name": "../output.json", "mimeType": "application/json", "text": "{}" }],
        }))
        .unwrap();
        assert!(result.validate(SideEffect::None).is_err());
    }
}
