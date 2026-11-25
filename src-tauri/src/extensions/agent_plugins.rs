use std::{
    collections::HashMap,
    sync::{mpsc, Mutex},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use super::{
    commands, enabled, friendly,
    packages::{self, PackageManifest},
    read_enablement, ExtensionStore,
};

const MAX_INPUT: usize = 16 * 1024;
const MAX_MATCH: usize = 32 * 1024;
const MATCH_TIMEOUT: Duration = Duration::from_secs(8);
const PAGE_SIZE: usize = 16;
const MAX_QUERY: usize = 1024;

type MatchReply = Result<Value, String>;

#[derive(Default)]
pub(crate) struct PendingMatches(Mutex<HashMap<String, mpsc::SyncSender<MatchReply>>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExtensionList {
    query: Option<String>,
    page: Option<usize>,
    #[serde(rename = "runId")]
    _run_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionSummary<'a> {
    id: &'a str,
    title: &'a str,
    keywords: &'a [String],
    matches_input: bool,
    command_count: usize,
}

impl<'a> From<&'a PackageManifest> for ExtensionSummary<'a> {
    fn from(manifest: &'a PackageManifest) -> Self {
        Self {
            id: &manifest.id,
            title: &manifest.title,
            keywords: &manifest.keywords,
            matches_input: manifest.has_matcher(),
            command_count: commands::manifest_commands(manifest).len(),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionPage<'a> {
    items: Vec<ExtensionSummary<'a>>,
    total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_page: Option<usize>,
}

#[derive(Serialize)]
struct ExtensionCatalogEntry<'a> {
    #[serde(flatten)]
    summary: ExtensionSummary<'a>,
    commands: Vec<commands::CommandMetadata<'a>>,
}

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

fn extension_page<'a>(
    manifests: impl Iterator<Item = &'a PackageManifest>,
    request: ExtensionList,
) -> Result<ExtensionPage<'a>, String> {
    let page = request.page.unwrap_or(1);
    if page == 0 {
        return Err("扩展目录页码从 1 开始。".into());
    }
    let query = request.query.unwrap_or_default();
    if query.len() > MAX_QUERY {
        return Err("扩展搜索词过长。".into());
    }
    let query = query.trim().to_lowercase();
    let start = (page - 1).saturating_mul(PAGE_SIZE);
    let mut total = 0;
    let mut items = Vec::new();
    for manifest in manifests {
        if !matches_query(manifest, &query) {
            continue;
        }
        if total >= start && items.len() < PAGE_SIZE {
            items.push(ExtensionSummary::from(manifest));
        }
        total += 1;
    }
    Ok(ExtensionPage {
        items,
        total,
        next_page: (total > start.saturating_add(PAGE_SIZE)).then(|| page + 1),
    })
}

fn matches_query(manifest: &PackageManifest, query: &str) -> bool {
    query.is_empty()
        || [&manifest.id, &manifest.title]
            .into_iter()
            .chain(&manifest.keywords)
            .any(|field| field.to_lowercase().contains(query))
        || commands::manifest_commands(manifest)
            .iter()
            .any(|command| command.matches_query(&manifest.id, query))
}

fn catalog_entry(manifest: &PackageManifest) -> ExtensionCatalogEntry<'_> {
    ExtensionCatalogEntry {
        summary: ExtensionSummary::from(manifest),
        commands: commands::manifest_commands(manifest)
            .iter()
            .map(|command| command.metadata(&manifest.id))
            .collect(),
    }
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
    if matches!(method, "extension.list" | "extension.catalog") {
        let packages = packages::installed_manifests(app)?;
        let manifests = packages
            .iter()
            .map(|(_, manifest)| manifest)
            .filter(|manifest| enabled(&enablement, &manifest.id));
        return if method == "extension.list" {
            let request = serde_json::from_value(args).map_err(friendly)?;
            serde_json::to_value(extension_page(manifests, request)?).map_err(friendly)
        } else {
            serde_json::to_value(manifests.map(catalog_entry).collect::<Vec<_>>()).map_err(friendly)
        };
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

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(index: usize) -> PackageManifest {
        serde_json::from_value(json!({
            "schemaVersion": 2,
            "id": format!("keyline.fixture{index:02}"),
            "title": format!("Fixture {index:02}"),
            "keywords": ["工具"],
            "capabilities": [],
            "tool": { "type": "custom", "entry": "index.html" },
        }))
        .unwrap()
    }

    fn options(query: Option<&str>, page: Option<usize>) -> ExtensionList {
        ExtensionList {
            query: query.map(str::to_owned),
            page,
            _run_id: uuid::Uuid::new_v4().to_string(),
        }
    }

    #[test]
    fn lists_summary_pages_and_searches_id_title_and_keywords() {
        let manifests = (0..34).map(manifest).collect::<Vec<_>>();
        let first = extension_page(manifests.iter(), options(None, None)).unwrap();
        assert_eq!(first.total, 34);
        assert_eq!(first.items.len(), 16);
        assert_eq!(first.next_page, Some(2));
        assert_eq!(first.items[0].id, "keyline.fixture00");

        let third = extension_page(manifests.iter(), options(Some(" 工具 "), Some(3))).unwrap();
        assert_eq!(third.total, 34);
        assert_eq!(third.items.len(), 2);
        assert_eq!(third.items[0].id, "keyline.fixture32");
        assert_eq!(third.next_page, None);
        let serialized = serde_json::to_value(third).unwrap();
        assert!(serialized["items"][0].get("commands").is_none());
        assert_eq!(serialized["items"][0]["commandCount"], 0);
        assert!(serialized.get("nextPage").is_none());

        for query in ["KEYLINE.FIXTURE31", "Fixture 31"] {
            let result = extension_page(manifests.iter(), options(Some(query), None)).unwrap();
            assert_eq!(result.total, 1);
            assert_eq!(result.items[0].id, "keyline.fixture31");
        }
        let beyond = extension_page(manifests.iter(), options(None, Some(usize::MAX))).unwrap();
        assert_eq!(beyond.total, 34);
        assert!(beyond.items.is_empty());
        assert!(extension_page(manifests.iter(), options(None, Some(0))).is_err());
        assert!(extension_page(
            manifests.iter(),
            options(Some(&"x".repeat(MAX_QUERY + 1)), None)
        )
        .is_err());
    }

    #[test]
    fn searches_command_metadata_and_exports_names_without_schemas() {
        let mut with_command = serde_json::to_value(manifest(0)).unwrap();
        with_command["matcher"] = json!("matcher.js");
        with_command["commands"] = json!({
            "version": 1,
            "commands": [{
                "id": "transform_json",
                "label": "格式化 JSON",
                "description": "Pretty-print a JSON document",
                "entry": "command.js",
                "parameters": {
                    "type": "object", "properties": {}, "required": [], "additionalProperties": false,
                },
                "sideEffect": "none",
            }],
        });
        let manifests = [serde_json::from_value(with_command).unwrap(), manifest(1)];
        let catalog =
            serde_json::to_value(manifests.iter().map(catalog_entry).collect::<Vec<_>>()).unwrap();
        let command = &catalog[0]["commands"][0];
        let name = command["name"].as_str().unwrap();
        for query in ["transform_json", "格式化", "PRETTY-PRINT", name] {
            let result = extension_page(manifests.iter(), options(Some(query), None)).unwrap();
            assert_eq!(result.total, 1);
            assert_eq!(result.items[0].command_count, 1);
            assert!(result.items[0].matches_input);
        }
        assert_eq!(command["label"], "格式化 JSON");
        assert_eq!(command.as_object().unwrap().len(), 3);
        assert_eq!(catalog[1]["commands"], json!([]));
    }
}
