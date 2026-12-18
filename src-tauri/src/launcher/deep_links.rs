use std::sync::Mutex;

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
pub(crate) struct PendingDeepLink(pub(crate) Mutex<Option<DeepLinkCommand>>);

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
    if let Ok(mut pending) = app.state::<PendingDeepLink>().0.lock() {
        *pending = Some(cmd.clone());
    }
    let handle = app.clone();
    let payload = cmd;
    let _ = app.run_on_main_thread(move || {
        let _ = show_agent_workspace_window(&handle, None);
        let _ = handle.emit_to(AGENT_WORKSPACE_WINDOW_LABEL, "keyline-deep-link", payload);
    });
}

#[tauri::command]
pub(crate) fn take_pending_deep_link(app: AppHandle) -> Option<DeepLinkCommand> {
    app.state::<PendingDeepLink>().0.lock().ok()?.take()
}
