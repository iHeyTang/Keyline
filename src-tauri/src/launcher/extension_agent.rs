use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;
use tauri::{Emitter, Manager, WebviewWindow};

use crate::extensions;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExtensionDraft {
    extension_id: String,
    label: String,
    prompt: String,
    context: Value,
}

#[derive(Default)]
pub(super) struct PendingDraft(Mutex<Option<ExtensionDraft>>);

#[tauri::command]
pub(super) fn take_extension_agent_draft(window: WebviewWindow) -> Option<ExtensionDraft> {
    if window.label() != "launcher" {
        return None;
    }
    window.state::<PendingDraft>().0.lock().ok()?.take()
}

#[tauri::command]
pub(super) async fn extension_open_agent(
    window: WebviewWindow,
    extension_id: String,
    label: String,
    prompt: String,
    context: Value,
) -> Result<(), String> {
    if !extensions::allows_extension(&window, &extension_id)
        || prompt.trim().is_empty()
        || prompt.chars().count() > 2000
        || label.trim().is_empty()
        || label.chars().count() > 120
        || serde_json::to_vec(&context)
            .map_err(|e| e.to_string())?
            .len()
            > 32 * 1024
    {
        return Err("无法交给 Agent，所选范围或描述无效。".into());
    }
    let app = window.app_handle().clone();
    let owner = extension_id.clone();
    extensions::extension_job(app.clone(), move |app| {
        extensions::check_tool_capability(app, &owner, extensions::ToolCapability::AgentOpen)
    })
    .await?;
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    window
        .run_on_main_thread(move || {
            let result = (|| {
                let launcher = app.get_webview_window("launcher").ok_or("找不到主面板。")?;
                let state = app.state::<PendingDraft>();
                let mut pending = state.0.lock().map_err(|_| "无法打开 Agent。")?;
                if pending.is_some() {
                    return Err("Agent 正在接收上一项内容，请稍后重试。".to_string());
                }
                super::show_launcher(&app).map_err(|e| e.to_string())?;
                *pending = Some(ExtensionDraft {
                    extension_id,
                    label,
                    prompt,
                    context,
                });
                if let Err(error) = launcher.emit_to("launcher", "extension-agent-ready", ()) {
                    pending.take();
                    return Err(error.to_string());
                }
                Ok(())
            })();
            let _ = tx.try_send(result);
        })
        .map_err(|e| e.to_string())?;
    rx.recv().await.ok_or("无法打开 Agent。")?
}
