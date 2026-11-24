use serde::Deserialize;
use serde_json::Value;
use tauri::WebviewWindow;

pub(super) const ID: &str = "keyline.hosts";

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum HostsRequest {
    Status,
    RequestAuthorization,
    OpenSettings,
    Apply { expected: String, content: String },
    Restore { expected: String },
}

#[tauri::command]
pub async fn extension_hosts(
    window: WebviewWindow,
    extension_id: String,
    request: HostsRequest,
) -> Result<Value, String> {
    if window.label() != "launcher" || extension_id != ID {
        return Err("此窗口或扩展无法访问系统 hosts。".into());
    }
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(move || native::run(&window, request))
        .await
        .map_err(super::friendly)?;

    #[cfg(not(target_os = "macos"))]
    {
        let _ = request;
        Err("当前系统不支持 Hosts 扩展。".into())
    }
}

pub(super) fn unregister(app: &tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    native::unregister(app)?;
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    Ok(())
}

#[cfg(target_os = "macos")]
#[path = "../../hosts-helper/unprivileged.rs"]
mod unprivileged;

#[cfg(target_os = "macos")]
mod native {
    use std::ffi::{c_char, CStr, CString};

    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use serde::{Deserialize, Serialize};
    use serde_json::{json, Value};
    use tauri::{AppHandle, Manager, WebviewWindow};
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

    use super::{
        super::{check_tool_capability, files, friendly, ExtensionStore, ToolCapability},
        unprivileged, HostsRequest, ID,
    };

    extern "C" {
        fn keyline_hosts_service(action: *const c_char) -> *mut c_char;
        fn keyline_hosts_writer(
            request: *const c_char,
            host_bundle_id: *const c_char,
        ) -> *mut c_char;
    }

    #[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
    #[serde(rename_all = "camelCase")]
    enum Authorization {
        Enabled,
        RequiresApproval,
        Unregistered,
        Unavailable,
    }

    #[derive(Deserialize)]
    struct ServiceReply {
        authorization: Option<Authorization>,
        error: Option<String>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct WriterReply {
        ok: bool,
        content: Option<String>,
        can_restore: Option<Value>,
        message: Option<String>,
    }

    fn decoded<T: serde::de::DeserializeOwned>(pointer: *mut c_char) -> Result<T, String> {
        if pointer.is_null() {
            return Err("Hosts 助手没有返回数据。".into());
        }
        // The native bridge returns a newly allocated, NUL-terminated JSON reply.
        unsafe {
            let result = serde_json::from_slice(CStr::from_ptr(pointer).to_bytes());
            libc::free(pointer.cast());
            result.map_err(|_| "Hosts 助手返回的数据无效。".into())
        }
    }

    fn service(action: &CStr) -> Result<Authorization, String> {
        let reply: ServiceReply = decoded(unsafe { keyline_hosts_service(action.as_ptr()) })?;
        if let Some(error) = reply.error {
            return Err(error);
        }
        reply
            .authorization
            .ok_or_else(|| "无法读取 macOS 授权状态。".into())
    }

    fn writer(app: &AppHandle, request: Value) -> Result<(String, bool), String> {
        let request = CString::new(request.to_string()).map_err(|error| error.to_string())?;
        let bundle_id =
            CString::new(app.config().identifier.as_str()).map_err(|error| error.to_string())?;
        let reply: WriterReply =
            decoded(unsafe { keyline_hosts_writer(request.as_ptr(), bundle_id.as_ptr()) })?;
        if !reply.ok {
            return Err(reply
                .message
                .unwrap_or_else(|| "Hosts 助手未能完成操作。".into()));
        }
        let content = reply.content.ok_or("Hosts 助手没有返回回读内容。")?;
        if content.len() > unprivileged::MAX_BYTES {
            return Err("Hosts 助手读取的文件超出大小限制。".into());
        }
        let can_restore = match reply.can_restore {
            Some(Value::Bool(value)) => value,
            // A daemon from an older app may still be running during an update.
            Some(Value::Number(value)) if value.as_u64() == Some(1) => true,
            Some(Value::Number(value)) if value.as_u64() == Some(0) => false,
            _ => return Err("Hosts 助手没有返回有效的恢复状态。".into()),
        };
        Ok((content, can_restore))
    }

    fn status(authorization: Authorization, (content, can_restore): (String, bool)) -> Value {
        json!({ "authorization": authorization, "content": content, "canRestore": can_restore })
    }

    fn read(app: &AppHandle, authorization: Authorization) -> Result<Value, String> {
        if authorization == Authorization::Enabled {
            match writer(app, json!({"action": "read"})) {
                Ok(snapshot) => return Ok(status(authorization, snapshot)),
                Err(error) => {
                    let mut snapshot =
                        status(service(c"status")?, (unprivileged::read_hosts()?, false));
                    if snapshot["authorization"] == "enabled" {
                        snapshot["writerError"] = Value::String(error);
                    }
                    return Ok(snapshot);
                }
            }
        }
        Ok(status(authorization, (unprivileged::read_hosts()?, false)))
    }

    fn validate_text(text: &str) -> Result<(), String> {
        if text.len() > unprivileged::MAX_BYTES || text.contains('\0') {
            return Err("Hosts 文本包含不支持的内容或超出大小限制。".into());
        }
        Ok(())
    }

    fn require_write_authorization() -> Result<Authorization, String> {
        let authorization = service(c"status")?;
        if authorization != Authorization::Enabled {
            return Err("请先在 macOS 系统设置中授权 Keyline Hosts 助手。".into());
        }
        Ok(authorization)
    }

    fn write(app: &AppHandle, request: Value) -> Result<Value, String> {
        Ok(status(
            require_write_authorization()?,
            writer(app, request)?,
        ))
    }

    fn write_prompt(
        request: &HostsRequest,
    ) -> Result<Option<(&'static str, String, &'static str)>, String> {
        Ok(match request {
            HostsRequest::Apply { expected, content } => {
                validate_text(expected)?;
                validate_text(content)?;
                Some((
                    "写入系统 Hosts？",
                    format!(
                        "Hosts 扩展请求将 {} 行配置写入 /etc/hosts。请确认已核对预览中的改动。",
                        content.lines().count()
                    ),
                    "写入",
                ))
            }
            HostsRequest::Restore { expected } => {
                validate_text(expected)?;
                Some((
                    "恢复系统 Hosts？",
                    "Hosts 扩展请求将 /etc/hosts 恢复为上次写入前的备份。".into(),
                    "恢复",
                ))
            }
            _ => None,
        })
    }

    pub(super) fn run(window: &WebviewWindow, request: HostsRequest) -> Result<Value, String> {
        let app = window.app_handle();
        let store = app.state::<ExtensionStore>();
        if let Some((title, description, button)) = write_prompt(&request)? {
            {
                let _guard = store.0.lock().map_err(friendly)?;
                check_tool_capability(app, ID, ToolCapability::HostsManage)?;
                require_write_authorization()?;
            }
            let dialogs = app.state::<files::FileSaveState>();
            let slot = files::window_slot(window.label()).ok_or("主窗口不可用。")?;
            let _dialog = dialogs.begin(slot)?;
            let confirmed = app
                .dialog()
                .message(description)
                .title(title)
                .parent(window)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    button.into(),
                    "取消".into(),
                ))
                .blocking_show();
            if !confirmed {
                return Err("已取消系统 Hosts 操作。".into());
            }
        }
        let _guard = store.0.lock().map_err(friendly)?;
        check_tool_capability(app, ID, ToolCapability::HostsManage)?;
        perform(app, request)
    }

    fn perform(app: &AppHandle, request: HostsRequest) -> Result<Value, String> {
        match request {
            HostsRequest::Status => read(app, service(c"status")?),
            HostsRequest::RequestAuthorization => read(app, service(c"register")?),
            HostsRequest::OpenSettings => {
                app.run_on_main_thread(|| {
                    let _ = service(c"openSettings");
                })
                .map_err(|error| error.to_string())?;
                Ok(Value::Null)
            }
            HostsRequest::Apply { expected, content } => write(
                app,
                json!({
                    "action": "apply",
                    "expectedBase64": STANDARD.encode(expected),
                    "contentBase64": STANDARD.encode(content),
                }),
            ),
            HostsRequest::Restore { expected } => write(
                app,
                json!({"action": "restore", "expectedBase64": STANDARD.encode(expected)}),
            ),
        }
    }

    pub(super) fn unregister(_app: &AppHandle) -> Result<(), String> {
        service(c"unregister").map(|_| ())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn only_system_writes_require_native_confirmation() {
            for request in [
                HostsRequest::Status,
                HostsRequest::RequestAuthorization,
                HostsRequest::OpenSettings,
            ] {
                assert!(write_prompt(&request).unwrap().is_none());
            }
            let apply = HostsRequest::Apply {
                expected: String::new(),
                content: "127.0.0.1 example.test\n".into(),
            };
            let restore = HostsRequest::Restore {
                expected: String::new(),
            };
            assert_eq!(write_prompt(&apply).unwrap().unwrap().2, "写入");
            assert_eq!(write_prompt(&restore).unwrap().unwrap().2, "恢复");
        }

        #[test]
        fn malformed_write_requests_never_reach_confirmation() {
            let apply = HostsRequest::Apply {
                expected: String::new(),
                content: "bad\0content".into(),
            };
            let restore = HostsRequest::Restore {
                expected: "x".repeat(unprivileged::MAX_BYTES + 1),
            };
            assert!(write_prompt(&apply).is_err());
            assert!(write_prompt(&restore).is_err());
        }
    }
}
