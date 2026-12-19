use std::{collections::VecDeque, sync::Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use super::{show_agent_workspace_window, AGENT_WORKSPACE_WINDOW_LABEL};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeepLinkCommand {
    pub(crate) action: String,
    pub(crate) raw_url: String,
    pub(crate) params: std::collections::BTreeMap<String, String>,
}

#[derive(Default)]
pub(crate) struct PendingDeepLink(Mutex<VecDeque<DeepLinkCommand>>);

pub(crate) fn parse_deep_link_url(raw: &str) -> Option<DeepLinkCommand> {
    let trimmed = raw.trim();
    let parsed = tauri::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "keyline" {
        return None;
    }
    let host = parsed.host_str().unwrap_or_default().trim().to_lowercase();
    let path_segments: Vec<String> = parsed
        .path()
        .trim_start_matches('/')
        .split('/')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let first_segment = path_segments
        .first()
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    let mut action = if !host.is_empty() {
        host
    } else if !first_segment.is_empty() {
        first_segment.clone()
    } else {
        "open".to_string()
    };
    if !matches!(
        action.as_str(),
        "task" | "run" | "open" | "auth" | "template" | "join-space" | "space"
    ) {
        return None;
    }
    let mut params = std::collections::BTreeMap::new();
    for (k, v) in parsed.query_pairs() {
        let key = k.trim();
        if !key.is_empty() {
            params.insert(key.to_string(), v.into_owned());
        }
    }
    if action == "template" && !params.contains_key("slug") && !first_segment.is_empty() {
        params.insert("slug".to_string(), first_segment.clone());
    }
    if action == "join-space" && !params.contains_key("code") && !first_segment.is_empty() {
        params.insert("code".to_string(), first_segment.clone());
    }
    if action == "space" {
        if !params.contains_key("spaceId") {
            if let Some(sid) = path_segments.first() {
                params.insert("spaceId".to_string(), sid.clone());
            }
        }
        if path_segments.len() >= 3 && path_segments[1].eq_ignore_ascii_case("template") {
            action = "space-template".to_string();
            if !params.contains_key("slug") {
                params.insert("slug".to_string(), path_segments[2].to_lowercase());
            }
        } else if params.contains_key("slug") {
            action = "space-template".to_string();
        }
    }
    Some(DeepLinkCommand {
        action,
        raw_url: trimmed.to_string(),
        params,
    })
}

pub(crate) fn dispatch_deep_link(app: &AppHandle, raw: &str) {
    let Some(cmd) = parse_deep_link_url(raw) else {
        return;
    };
    // The Windows protocol can be invoked by any site. Navigation and OAuth
    // callbacks go through their own handlers; work requests need user intent.
    #[cfg(windows)]
    if matches!(cmd.action.as_str(), "task" | "run") {
        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
        let prompt = if cmd.action == "task" {
            crate::i18n::tr("外部链接请求创建并执行任务。确认来源和内容后再继续。", "An external link wants to create and run a task. Check its source and contents before continuing.")
        } else {
            crate::i18n::tr("外部链接请求运行自动化。确认来源和参数后再继续。", "An external link wants to run an automation. Check its source and parameters before continuing.")
        };
        let details = cmd
            .params
            .iter()
            .map(|(key, value)| format!("{} = {}", key.escape_debug(), value.escape_debug()))
            .collect::<Vec<_>>()
            .join("\n");
        // Never approve a request whose parameters cannot fit in the prompt.
        if details.chars().count() > 2000 || details.is_empty() {
            app.dialog()
                .message(crate::i18n::tr(
                    "无法完整预览请求，请在 Keyline 中手动发起。",
                    "This request cannot be previewed in full. Start it in Keyline instead.",
                ))
                .show(|_| {});
            return;
        }
        let handle = app.clone();
        app.dialog()
            .message(format!("{prompt}\n\n{details}"))
            .title("Keyline")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancel)
            .show(move |approved| {
                if approved {
                    enqueue(&handle, cmd);
                }
            });
        return;
    }
    enqueue(app, cmd);
}

fn enqueue(app: &AppHandle, cmd: DeepLinkCommand) {
    if let Ok(mut pending) = app.state::<PendingDeepLink>().0.lock() {
        if pending.len() >= 32 {
            return;
        }
        pending.push_back(cmd);
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let _ = show_agent_workspace_window(&handle, None);
        // Only wake the consumer. Both cold start and reactivation pop from
        // the same queue so changing organization cannot replay a task.
        let _ = handle.emit_to(AGENT_WORKSPACE_WINDOW_LABEL, "keyline-deep-link", ());
    });
}

#[tauri::command]
pub(crate) fn take_pending_deep_link(window: tauri::WebviewWindow) -> Option<DeepLinkCommand> {
    if window.label() != AGENT_WORKSPACE_WINDOW_LABEL {
        return None;
    }
    window.state::<PendingDeepLink>().0.lock().ok()?.pop_front()
}
