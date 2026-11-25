use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use super::{
    friendly,
    packages::{Capability, PackageManifest},
    system_utilities::{
        self, BrewAction, BrewInstallation, BrewKind, HomebrewRequest, MoleRequest, MoleTask,
    },
};

#[derive(Clone, Copy)]
enum Service {
    BrewStatus,
    BrewInventory,
    BrewInstall,
    BrewChange,
    MoleStatus,
    MoleInstall,
    MoleCleanupPreview,
    MoleCleanupApply,
    MoleUninstallInventory,
    MoleUninstallPreview,
    MoleUninstallApply,
}

impl Service {
    fn resolve(extension_id: &str, name: &str) -> Result<Self, String> {
        use system_utilities::{HOMEBREW_ID, MOLE_ID};
        match (extension_id, name) {
            (HOMEBREW_ID, "homebrew.status") => Ok(Self::BrewStatus),
            (HOMEBREW_ID, "homebrew.inventory") => Ok(Self::BrewInventory),
            (HOMEBREW_ID, "homebrew.install") => Ok(Self::BrewInstall),
            (HOMEBREW_ID, "homebrew.change") => Ok(Self::BrewChange),
            (MOLE_ID, "mole.status") => Ok(Self::MoleStatus),
            (MOLE_ID, "mole.install") => Ok(Self::MoleInstall),
            (MOLE_ID, "mole.cleanupPreview") => Ok(Self::MoleCleanupPreview),
            (MOLE_ID, "mole.cleanupApply") => Ok(Self::MoleCleanupApply),
            (MOLE_ID, "mole.uninstallInventory") => Ok(Self::MoleUninstallInventory),
            (MOLE_ID, "mole.uninstallPreview") => Ok(Self::MoleUninstallPreview),
            (MOLE_ID, "mole.uninstallApply") => Ok(Self::MoleUninstallApply),
            _ => Err("此扩展无权访问声明的系统命令。".into()),
        }
    }

    fn capability(self) -> Capability {
        match self {
            Self::BrewStatus | Self::BrewInventory | Self::BrewInstall | Self::BrewChange => {
                Capability::HomebrewManage
            }
            _ => Capability::MoleManage,
        }
    }

    fn mutates(self) -> bool {
        matches!(
            self,
            Self::BrewInstall
                | Self::BrewChange
                | Self::MoleInstall
                | Self::MoleCleanupApply
                | Self::MoleUninstallApply
        )
    }
}

pub(super) fn validate(
    manifest: &PackageManifest,
    service: &str,
    mutates: bool,
) -> Result<(), String> {
    let service = Service::resolve(&manifest.id, service)?;
    if !manifest.has_capability(service.capability()) || mutates != service.mutates() {
        return Err("系统命令的权限或副作用声明无效。".into());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyArguments {}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BrewChange {
    installation_id: Option<BrewInstallation>,
    action: BrewAction,
    kind: BrewKind,
    name: String,
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum InventoryView {
    #[default]
    Installed,
    Outdated,
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum InventoryKind {
    #[default]
    All,
    Formula,
    Cask,
}

impl InventoryKind {
    fn matches(self, kind: &str) -> bool {
        matches!(
            (self, kind),
            (Self::All, _) | (Self::Formula, "formula") | (Self::Cask, "cask")
        )
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InventoryArguments {
    installation_id: Option<BrewInstallation>,
    #[serde(default)]
    view: InventoryView,
    #[serde(default)]
    kind: InventoryKind,
    #[serde(default)]
    query: String,
    #[serde(default = "first_page")]
    page: usize,
}

fn first_page() -> usize {
    1
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewToken {
    token: String,
}

fn preview_token(arguments: Value) -> Result<String, String> {
    let args: PreviewToken = serde_json::from_value(arguments).map_err(friendly)?;
    uuid::Uuid::parse_str(&args.token)
        .map(|token| token.to_string())
        .map_err(|_| "Mole 预览标识无效。".into())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AppInventoryArguments {
    #[serde(default)]
    query: String,
    #[serde(default = "first_page")]
    page: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UninstallTarget {
    path: String,
}

pub(super) fn run(
    app: &AppHandle,
    extension_id: &str,
    service: &str,
    arguments: Value,
    cancelled: impl Fn() -> bool,
) -> Result<Value, String> {
    let service = Service::resolve(extension_id, service)?;
    super::check_tool_capability(app, extension_id, service.capability())?;
    let window = app.get_webview_window("launcher").ok_or("主窗口不可用。")?;
    let brew = |request| system_utilities::run_homebrew(&window, request, &cancelled);
    let mole = |request| system_utilities::run_mole(&window, request, &cancelled);
    let brew_installation = |id| select_installation(id, || brew(HomebrewRequest::Status));

    let output = match service {
        Service::BrewInventory => {
            let args: InventoryArguments = serde_json::from_value(arguments).map_err(friendly)?;
            if args.page == 0 || args.page > 10_000 || args.query.len() > 400 {
                return Err("Homebrew 查询的页码或搜索词无效。".into());
            }
            let installation_id = brew_installation(args.installation_id)?;
            let record = brew(HomebrewRequest::Inventory { installation_id })?;
            inventory_page(&record, installation_id, args)?
        }
        Service::BrewChange => {
            let args: BrewChange = serde_json::from_value(arguments).map_err(friendly)?;
            let result = brew(HomebrewRequest::Change {
                installation_id: brew_installation(args.installation_id)?,
                action: args.action,
                kind: args.kind,
                name: args.name,
            })?;
            return Ok(report(result, "homebrew-operation.txt", None));
        }
        Service::MoleCleanupApply => {
            let result = mole(MoleRequest::Clean {
                token: preview_token(arguments)?,
            })?;
            return Ok(report(result, "mole-cleanup-result.txt", None));
        }
        Service::MoleUninstallInventory => {
            let args: AppInventoryArguments =
                serde_json::from_value(arguments).map_err(friendly)?;
            if args.page == 0 || args.page > 10_000 || args.query.len() > 400 {
                return Err("Mole 查询的页码或搜索词无效。".into());
            }
            let rows = mole(MoleRequest::TaskInventory {
                task: MoleTask::Uninstall,
                include_icons: Some(false),
                refresh: None,
            })?;
            app_inventory_page(rows, args)?
        }
        Service::MoleUninstallPreview => {
            let args: UninstallTarget = serde_json::from_value(arguments).map_err(friendly)?;
            let mut result = mole(MoleRequest::TaskPreview {
                task: MoleTask::Uninstall,
                target: Some(args.path.clone()),
            })?;
            result["path"] = json!(args.path);
            return Ok(report(result, "mole-uninstall-preview.txt", None));
        }
        Service::MoleUninstallApply => {
            let result = mole(MoleRequest::TaskApply {
                token: preview_token(arguments)?,
                task: Some(MoleTask::Uninstall),
            })?;
            return Ok(report(result, "mole-uninstall-result.txt", None));
        }
        _ => {
            serde_json::from_value::<EmptyArguments>(arguments).map_err(friendly)?;
            match service {
                Service::BrewStatus => brew(HomebrewRequest::Status)?,
                Service::BrewInstall => brew(HomebrewRequest::Install)?,
                Service::MoleStatus => mole(MoleRequest::Status)?,
                Service::MoleInstall => mole(MoleRequest::Install)?,
                Service::MoleCleanupPreview => {
                    let result = mole(MoleRequest::Preview)?;
                    return Ok(report(
                        result,
                        "mole-cleanup-preview.txt",
                        Some("mole-cleanup-files.txt"),
                    ));
                }
                _ => unreachable!(),
            }
        }
    };
    Ok(json!({ "output": output }))
}

fn select_installation(
    requested: Option<BrewInstallation>,
    status: impl FnOnce() -> Result<Value, String>,
) -> Result<BrewInstallation, String> {
    match requested {
        Some(id) => Ok(id),
        None => serde_json::from_value(status()?["preferredId"].clone())
            .map_err(|_| "未检测到 Homebrew。".into()),
    }
}

const PAGE_SIZE: usize = 20;

fn app_inventory_page(rows: Value, args: AppInventoryArguments) -> Result<Value, String> {
    let rows = rows.as_array().ok_or("Mole 返回了无效的应用列表。")?;
    let query = args.query.trim().to_lowercase();
    let mut matches: Vec<_> = rows
        .iter()
        .filter(|row| {
            ["name", "path"].into_iter().any(|key| {
                row[key]
                    .as_str()
                    .is_some_and(|text| text.to_lowercase().contains(&query))
            })
        })
        .collect();
    matches.sort_by_key(|row| (row["name"].as_str(), row["path"].as_str()));
    let matched = matches.len();
    let start = (args.page - 1) * PAGE_SIZE;
    let apps: Vec<_> = matches.into_iter().skip(start).take(PAGE_SIZE).collect();
    Ok(json!({
        "installedTotal": rows.len(), "matched": matched,
        "page": args.page, "pageSize": PAGE_SIZE,
        "nextPage": (start + PAGE_SIZE < matched).then_some(args.page + 1), "apps": apps,
    }))
}

fn read_inventory(record: &Value, key: &str) -> Result<Value, String> {
    let text = record[key].as_str().unwrap_or_default();
    let value: Value =
        serde_json::from_str(text).map_err(|_| "Homebrew 返回了无法读取的软件包列表。")?;
    if !value["formulae"].is_array() || !value["casks"].is_array() {
        return Err("Homebrew 返回了无法读取的软件包列表。".into());
    }
    Ok(value)
}

fn rows(inventory: &Value, view: InventoryView) -> impl Iterator<Item = Value> + '_ {
    [("formula", "formulae"), ("cask", "casks")]
        .into_iter()
        .flat_map(move |(kind, key)| {
            inventory[key]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(move |item| {
                    let name = match (view, kind) {
                        (InventoryView::Outdated, _) => item["full_name"]
                            .as_str()
                            .or(item["full_token"].as_str())
                            .or(item["name"].as_str()),
                        (_, "formula") => item["full_name"].as_str().or(item["name"].as_str()),
                        _ => item["full_token"].as_str().or(item["token"].as_str()),
                    }?;
                    let mut row = json!({ "name": name, "kind": kind });
                    if let Some(pinned) = item["pinned"].as_bool() {
                        row["pinned"] = json!(pinned);
                    }
                    if let Some(description) = item["desc"]
                        .as_str()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                    {
                        row["description"] = json!(description);
                    }
                    if let Some(title) = item["name"].get(0).and_then(Value::as_str) {
                        row["displayName"] = json!(title);
                    }
                    match view {
                        InventoryView::Outdated => {
                            row["installedVersions"] = item["installed_versions"].clone();
                            row["availableVersion"] = item["current_version"].clone();
                        }
                        InventoryView::Installed if kind == "formula" => {
                            let versions: Vec<_> = item["installed"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter_map(|item| item["version"].as_str())
                                .collect();
                            row["installedVersions"] = json!(versions);
                        }
                        InventoryView::Installed => {
                            row["installedVersions"] =
                                if let Some(version) = item["installed"].as_str() {
                                    json!([version])
                                } else {
                                    item["installed"].clone()
                                };
                        }
                    }
                    Some(row)
                })
        })
}

fn inventory_page(
    record: &Value,
    id: BrewInstallation,
    args: InventoryArguments,
) -> Result<Value, String> {
    let installed = read_inventory(record, "installed")?;
    let outdated = read_inventory(record, "outdated");
    let outdated_error = outdated
        .as_ref()
        .err()
        .map(|error| record["outdatedError"].as_str().unwrap_or(error));
    let chosen = match args.view {
        InventoryView::Installed => &installed,
        InventoryView::Outdated => outdated
            .as_ref()
            .map_err(|_| outdated_error.unwrap_or_default().to_owned())?,
    };
    let query = args.query.trim().to_lowercase();
    let mut matches: Vec<_> = rows(chosen, args.view)
        .filter(|row| {
            args.kind.matches(row["kind"].as_str().unwrap_or_default())
                && ["name", "displayName", "description"]
                    .into_iter()
                    .any(|key| {
                        row[key]
                            .as_str()
                            .is_some_and(|value| value.to_lowercase().contains(&query))
                    })
        })
        .collect();
    matches.sort_by(|a, b| {
        a["name"]
            .as_str()
            .cmp(&b["name"].as_str())
            .then_with(|| a["kind"].as_str().cmp(&b["kind"].as_str()))
    });
    let matched = matches.len();
    let start = (args.page - 1) * PAGE_SIZE;
    let packages: Vec<_> = matches.into_iter().skip(start).take(PAGE_SIZE).collect();
    let mut result = json!({
        "installationId": id,
        "view": match args.view { InventoryView::Installed => "installed", InventoryView::Outdated => "outdated" },
        "installedTotal": rows(&installed, InventoryView::Installed).count(),
        "outdatedTotal": outdated.as_ref().ok().map(|data| rows(data, InventoryView::Outdated).count()),
        "matched": matched,
        "page": args.page,
        "pageSize": PAGE_SIZE,
        "nextPage": (start + PAGE_SIZE < matched).then_some(args.page + 1),
        "packages": packages,
    });
    if let Some(error) = outdated_error {
        result["outdatedError"] = json!(error);
    }
    Ok(result)
}

fn report(mut result: Value, output_file: &str, details_file: Option<&str>) -> Value {
    let mut artifacts = Vec::new();
    if let Some(name) = details_file {
        if let Some(details) = result
            .as_object_mut()
            .and_then(|value| value.remove("details"))
        {
            artifacts.push(json!({ "name": name, "mimeType": "text/plain", "text": details }));
        }
    }
    if let Some(log) = result["output"].as_str().filter(|log| log.len() > 700) {
        let mut head = 340;
        while !log.is_char_boundary(head) {
            head -= 1;
        }
        let mut tail = log.len() - 340;
        while !log.is_char_boundary(tail) {
            tail += 1;
        }
        let summary = format!("{}\n…\n{}", &log[..head], &log[tail..]);
        artifacts.push(json!({ "name": output_file, "mimeType": "text/plain", "text": log }));
        result["output"] = json!(summary);
    }
    json!({ "output": result, "artifacts": artifacts })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(id: &str, capability: Option<&str>) -> PackageManifest {
        serde_json::from_value(json!({
            "schemaVersion": 2, "id": id, "title": "Fixture", "keywords": [],
            "capabilities": capability.into_iter().collect::<Vec<_>>(),
            "search": { "layout": "result", "enterLabel": "Open" },
            "tool": { "type": "custom", "entry": "index.html" },
        }))
        .unwrap()
    }

    #[test]
    fn validates_owner_capability_and_effect_for_native_services() {
        let brew = manifest("keyline.homebrew", Some("homebrew.manage"));
        let mole = manifest("keyline.mole", Some("mole.manage"));
        assert!(validate(&brew, "homebrew.inventory", false).is_ok());
        assert!(validate(&brew, "homebrew.change", true).is_ok());
        assert!(validate(&brew, "homebrew.change", false).is_err());
        assert!(validate(&brew, "homebrew.status", true).is_err());
        assert!(validate(&mole, "mole.cleanupPreview", false).is_ok());
        assert!(validate(&mole, "mole.cleanupApply", true).is_ok());
        assert!(validate(&mole, "mole.uninstallInventory", false).is_ok());
        assert!(validate(&mole, "mole.uninstallPreview", false).is_ok());
        assert!(validate(&mole, "mole.uninstallApply", true).is_ok());
        assert!(validate(&mole, "mole.uninstallApply", false).is_err());
        assert!(validate(&mole, "homebrew.status", false).is_err());
        assert!(validate(&manifest("keyline.mole", None), "mole.status", false).is_err());
        assert!(validate(&mole, "mole.clean --yes", true).is_err());
    }

    #[test]
    fn lists_mole_application_paths_and_rejects_non_uuid_plan_tokens() {
        let rows = json!([
            { "name": "Example Editor", "path": "/Applications/Editor.app", "size": "4 MB" },
            { "name": "Music", "path": "/Applications/Music.app" },
        ]);
        let args = serde_json::from_value(json!({ "query": "editor.app" })).unwrap();
        let data = app_inventory_page(rows, args).unwrap();
        assert_eq!(data["installedTotal"], 2);
        assert_eq!(data["matched"], 1);
        assert_eq!(data["apps"][0]["path"], "/Applications/Editor.app");
        assert!(preview_token(json!({ "token": "invented" })).is_err());
        assert!(preview_token(json!({ "token": uuid::Uuid::new_v4().to_string() })).is_ok());
    }

    #[test]
    fn preserves_live_inventory_versions_and_reports_query_and_page_totals() {
        let formulae: Vec<_> = (0..21)
            .map(|index| {
                json!({
                    "full_name": format!("user/tap/lib{index:02}"), "desc": "  Useful library  ",
                    "installed": [{"version": "1.0"}, {"version": "2.0"}], "pinned": index == 20,
                })
            })
            .collect();
        let record = json!({
            "installed": json!({ "formulae": formulae, "casks": [{ "token": "browser", "installed": "1.0" }] }).to_string(),
            "outdated": json!({ "formulae": [], "casks": [{
                "name": "browser", "installed_versions": ["1.0"], "current_version": "2.0",
            }] }).to_string(),
        });
        let args =
            serde_json::from_value(json!({ "kind": "formula", "query": "USEFUL", "page": 2 }))
                .unwrap();
        let installed = inventory_page(&record, BrewInstallation::AppleSilicon, args).unwrap();
        assert_eq!(installed["installedTotal"], 22);
        assert_eq!(installed["matched"], 21);
        assert_eq!(installed["outdatedTotal"], 1);
        assert_eq!(
            installed["packages"],
            json!([{
                "name": "user/tap/lib20", "kind": "formula", "description": "Useful library",
                "installedVersions": ["1.0", "2.0"], "pinned": true,
            }])
        );
        assert!(installed["nextPage"].is_null());

        let args = serde_json::from_value(json!({ "view": "outdated", "kind": "cask" })).unwrap();
        let outdated = inventory_page(&record, BrewInstallation::Intel, args).unwrap();
        assert_eq!(outdated["installationId"], "intel");
        assert_eq!(outdated["packages"][0]["availableVersion"], "2.0");
        assert_eq!(outdated["packages"][0]["installedVersions"], json!(["1.0"]));
    }

    #[test]
    fn keeps_installed_inventory_available_if_update_lookup_fails() {
        let record = json!({
            "installed": r#"{"formulae":[],"casks":[]}"#,
            "outdated": "", "outdatedError": "update lookup failed",
        });
        let args = serde_json::from_value(json!({})).unwrap();
        let result = inventory_page(&record, BrewInstallation::Intel, args).unwrap();
        assert_eq!(result["installedTotal"], 0);
        assert!(result["outdatedTotal"].is_null());
        assert_eq!(result["outdatedError"], "update lookup failed");
        let args = serde_json::from_value(json!({ "view": "outdated" })).unwrap();
        assert_eq!(
            inventory_page(&record, BrewInstallation::Intel, args).unwrap_err(),
            "update lookup failed"
        );
    }

    #[test]
    fn keeps_preview_token_and_full_logs_and_preserves_terminal_handoff_state() {
        let log = "预览".repeat(440) + "\n可以释放 2 GB";
        let result = report(
            json!({
                "token": "fixture-token", "output": log, "details": "detailed paths",
            }),
            "summary.txt",
            Some("files.txt"),
        );
        assert_eq!(result["output"]["token"], "fixture-token");
        assert!(result["output"]["output"].as_str().unwrap().len() < 710);
        assert!(result["output"]["output"]
            .as_str()
            .unwrap()
            .ends_with("可以释放 2 GB"));
        assert_eq!(result["artifacts"][0]["text"], "detailed paths");
        assert_eq!(result["artifacts"][1]["text"], log);
        let started = report(json!({ "started": true }), "unused.txt", None);
        assert_eq!(started["output"], json!({ "started": true }));
    }
}
