use std::{
    collections::HashMap,
    sync::{mpsc, Mutex},
    time::{Duration, Instant},
};

use serde_json::{json, Value};
use tauri::{Emitter, Manager, WebviewWindow};

use super::friendly;

const WIRE_LIMIT: usize = 17 * 1024 * 1024;
type Reply = Result<Value, String>;

#[derive(Default)]
pub(crate) struct PendingCommands(Mutex<HashMap<String, (String, mpsc::SyncSender<Reply>)>>);

pub(super) fn run(
    window: &WebviewWindow,
    extension_id: &str,
    entry: &str,
    arguments: &Value,
    attachments: &Value,
    background: bool,
    cancelled: &impl Fn() -> bool,
) -> Reply {
    let pending = window.state::<PendingCommands>();
    let id = uuid::Uuid::new_v4().to_string();
    let label = window.label();
    let (sender, receiver) = mpsc::sync_channel(1);
    {
        let mut active = pending.0.lock().map_err(friendly)?;
        if !super::allows_extension(window, extension_id) {
            return Err("扩展窗口已关闭。".into());
        }
        if active.len() >= 4 {
            return Err("正在运行的扩展命令过多。".into());
        }
        active.insert(id.clone(), (label.to_owned(), sender));
    }
    let deadline = Instant::now() + Duration::from_secs(120);
    let result = window
        .app_handle()
        .emit_to(label, "extension-web-command", json!({
            "id": id, "extensionId": extension_id, "entry": entry,
            "arguments": arguments, "attachments": attachments, "background": background,
        }))
        .map_err(friendly)
        .and_then(|_| loop {
            if cancelled() {
                break Err("已停止扩展命令。".into());
            }
            if Instant::now() >= deadline {
                break Err("扩展命令运行超时。".into());
            }
            match receiver.recv_timeout(Duration::from_millis(50)) {
                Ok(reply) => break reply,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(error) => break Err(friendly(error)),
            }
        });
    if pending.0.lock().map_err(friendly)?.remove(&id).is_some() {
        let _ = window
            .app_handle()
            .emit_to(label, "extension-web-command-end", id);
    }
    result
}

pub(crate) fn close_window_commands(app: &tauri::AppHandle, label: &str) {
    if let Ok(mut active) = app.state::<PendingCommands>().0.lock() {
        active.retain(|_, (owner, _)| owner != label);
    }
}

#[tauri::command]
pub(crate) fn extension_web_command_reply(
    window: WebviewWindow,
    id: String,
    result: Option<Value>,
    error: Option<String>,
) -> Result<(), String> {
    let pending = window.state::<PendingCommands>();
    let mut active = pending.0.lock().map_err(friendly)?;
    if active
        .get(&id)
        .is_none_or(|(label, _)| label != window.label())
    {
        return Err("扩展命令已结束或不属于此窗口。".into());
    }
    let (_, sender) = active.remove(&id).expect("matched pending command");
    drop(active);
    let reply = match (result, error) {
        (Some(result), None)
            if serde_json::to_vec(&result).map_err(friendly)?.len() <= WIRE_LIMIT =>
        {
            Ok(result)
        }
        (None, Some(error)) if error.len() <= 1024 => Err(error),
        _ => Err("扩展命令返回结果无效或过大。".into()),
    };
    let _ = sender.try_send(reply);
    Ok(())
}
