use std::{
    collections::HashMap,
    sync::{mpsc, Mutex},
    time::{Duration, Instant},
};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use super::{enabled, friendly, packages, read_enablement, ExtensionStore};

const MAX_INPUT: usize = 16 * 1024;
const MAX_MATCH: usize = 32 * 1024;
const MATCH_TIMEOUT: Duration = Duration::from_secs(8);

type MatchReply = Result<Value, String>;

#[derive(Default)]
pub(crate) struct PendingMatches(Mutex<HashMap<String, mpsc::SyncSender<MatchReply>>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionUse {
    extension_id: String,
    operation: Operation,
    #[serde(default)]
    input: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Operation {
    Match,
    Open,
}

pub(crate) fn dispatch(
    app: &AppHandle,
    method: &str,
    args: Value,
    cancelled: impl Fn() -> bool,
) -> MatchReply {
    let store = app.state::<ExtensionStore>();
    let guard = store.0.lock().map_err(friendly)?;
    let enablement = read_enablement(app)?;
    if method == "extension.list" {
        let list: Vec<_> = packages::installed_manifests(app)?
            .into_iter()
            .map(|(_, manifest)| manifest)
            .filter(|manifest| enabled(&enablement, &manifest.id))
            .map(|manifest| {
                json!({ "id": manifest.id, "title": manifest.title,
                    "keywords": manifest.keywords, "matchesInput": manifest.has_matcher() })
            })
            .collect();
        return Ok(json!(list));
    }
    let request: ExtensionUse = serde_json::from_value(args).map_err(friendly)?;
    if request.input.len() > MAX_INPUT {
        return Err("扩展输入过长。".into());
    }
    let manifest = packages::get(app, &request.extension_id)?
        .filter(|manifest| enabled(&enablement, &manifest.id))
        .ok_or("扩展已停用或移除。")?;
    drop(guard);
    match request.operation {
        Operation::Open => Ok(
            json!({ "extensionId": manifest.id, "title": manifest.title, "input": request.input }),
        ),
        Operation::Match if manifest.has_matcher() => {
            request_match(app, &manifest.id, &request.input, cancelled)
        }
        Operation::Match => Err("该扩展使用交互页面，可以请求打开。".into()),
    }
}

fn request_match(
    app: &AppHandle,
    extension_id: &str,
    input: &str,
    cancelled: impl Fn() -> bool,
) -> MatchReply {
    let registry = app.state::<PendingMatches>();
    let id = uuid::Uuid::new_v4().to_string();
    let (sender, result) = mpsc::sync_channel(1);
    registry
        .0
        .lock()
        .map_err(friendly)?
        .insert(id.clone(), sender);
    let deadline = Instant::now() + MATCH_TIMEOUT;
    let reply = app
        .emit_to(
            "launcher",
            "agent-extension-match",
            json!({ "id": id, "extensionId": extension_id, "input": input }),
        )
        .map_err(friendly)
        .and_then(|_| loop {
            if cancelled() {
                break Err("Agent 已停止该任务。".into());
            }
            if Instant::now() >= deadline {
                break Err("扩展匹配超时。".into());
            }
            match result.recv_timeout(Duration::from_millis(50)) {
                Ok(reply) => break reply,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(error) => break Err(friendly(error)),
            }
        });
    registry.0.lock().map_err(friendly)?.remove(&id);
    reply
}

#[tauri::command]
pub(crate) fn agent_extension_match_reply(
    window: WebviewWindow,
    id: String,
    result: Option<Value>,
    error: Option<String>,
) -> Result<(), String> {
    if window.label() != "launcher" {
        return Err("当前窗口无法返回扩展匹配结果。".into());
    }
    let pending = window.state::<PendingMatches>();
    if let Some(sender) = pending.0.lock().map_err(friendly)?.remove(&id) {
        let reply = match (result, error) {
            (Some(result), None)
                if serde_json::to_vec(&result).map_err(friendly)?.len() <= MAX_MATCH =>
            {
                Ok(result)
            }
            (None, Some(error)) if error.len() <= 1024 => Err(error),
            _ => Err("扩展匹配结果无效或过长。".into()),
        };
        let _ = sender.try_send(reply);
    }
    Ok(())
}
