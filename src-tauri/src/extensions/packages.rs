use std::{
    collections::BTreeSet,
    fs, io,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use super::{
    commands, custom_views, data_path, friendly, hosts, icons, is_link, read_json, save_json,
    system_utilities, Imported,
};
use crate::raycast;

pub(super) mod bundled;

const FILE_NAME: &str = "keyline-extension.json";
const MANIFEST_LIMIT: u64 = 64 * 1024;
// Keep the original file name and record shape for installed custom views.
const BUNDLE_INSTALL_NAME: &str = "custom-install.json";
const BUNDLE_INSTALL_LIMIT: u64 = MANIFEST_LIMIT + 1024;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct BundleInstall {
    manifest: PackageManifest,
    bundle: String,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PackageManifest {
    schema_version: u32,
    pub(super) id: String,
    pub(super) title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    pub(super) keywords: Vec<String>,
    capabilities: Vec<Capability>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    context_inputs: crate::context::ContextDemand,
    #[serde(skip_serializing_if = "Option::is_none")]
    matcher: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    search: Option<Search>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) commands: Option<commands::Declaration>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) agent_tools: Option<commands::LegacyDeclaration>,
    tool: Tool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPackage {
    #[serde(flatten)]
    pub(super) manifest: PackageManifest,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) icon_data_url: Option<String>,
}

#[derive(Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Capability {
    #[serde(rename = "agent.open")]
    AgentOpen,
    #[serde(rename = "agent.tools")]
    AgentTools,
    #[serde(rename = "ai.generateText")]
    AiGenerateText,
    #[serde(rename = "clipboard.capture")]
    ClipboardCapture,
    #[serde(rename = "clipboard.writeImage")]
    ClipboardWriteImage,
    #[serde(rename = "clipboard.writeText")]
    ClipboardWriteText,
    #[serde(rename = "screen.pickColor")]
    ScreenPickColor,
    #[serde(rename = "files.save")]
    FilesSave,
    #[serde(rename = "files.search")]
    FilesSearch,
    #[serde(rename = "hosts.manage")]
    HostsManage,
    #[serde(rename = "mole.manage")]
    MoleManage,
    #[serde(rename = "homebrew.manage")]
    HomebrewManage,
    #[serde(rename = "records")]
    Records,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Search {
    layout: Layout,
    enter_label: String,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Layout {
    Comparison,
    Result,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Tool {
    Custom {
        entry: String,
        // Older packages and install records may still declare a title toolbar.
        #[serde(rename = "toolbar", skip_serializing)]
        _legacy_toolbar: Option<String>,
    },
}

impl PackageManifest {
    pub(super) fn has_matcher(&self) -> bool {
        self.matcher.is_some()
    }

    pub(super) fn has_capability(&self, capability: Capability) -> bool {
        self.capabilities.contains(&capability)
    }

    pub(super) fn collect_context_inputs(&self, enablement: &super::Enablement, fields: &mut crate::context::ContextDemand) {
        if self.has_matcher() && super::enabled(enablement, &self.id) {
            fields.extend(self.context_inputs.iter().copied());
        }
    }

    fn has_legacy_tools(&self) -> bool {
        self.agent_tools.is_some() || self.has_capability(Capability::AgentTools)
    }

    fn validate(&self) -> Result<(), String> {
        if self.schema_version != 2 {
            return Err("Keyline 暂不支持此扩展清单版本。".into());
        }
        if !valid_id(&self.id) || !valid_label(&self.title) {
            return Err("扩展清单需要有效的 ID 和名称。".into());
        }
        if self
            .icon
            .as_ref()
            .is_some_and(|path| path.contains('/') || !icons::is_png_path(path))
        {
            return Err("扩展图标必须是扩展文件夹中的 PNG 文件名。".into());
        }
        if self.keywords.len() > 64 || !self.keywords.iter().all(|keyword| valid_label(keyword)) {
            return Err("扩展搜索关键词无效。".into());
        }
        if self
            .matcher
            .as_ref()
            .is_some_and(|path| !custom_views::matcher_path(path))
        {
            return Err("扩展匹配器需要使用有效的 JavaScript 文件路径。".into());
        }
        if self
            .search
            .as_ref()
            .is_some_and(|search| !valid_label(&search.enter_label))
        {
            return Err("扩展的搜索操作定义无效。".into());
        }
        if self.search.is_none() && self.matcher.is_none() {
            return Err("扩展需要声明搜索入口或匹配器。".into());
        }
        if self.has_capability(Capability::ClipboardCapture)
            && !self.has_capability(Capability::Records)
        {
            return Err("剪贴板采集需要扩展声明 records 能力。".into());
        }
        if self.has_capability(Capability::HostsManage) && self.id != hosts::ID {
            return Err("Hosts 管理仅供 Keyline Hosts 扩展使用。".into());
        }

        if self.has_capability(Capability::MoleManage) && self.id != system_utilities::MOLE_ID {
            return Err("Mole 能力仅供 Keyline-Mole 扩展使用。".into());
        }
        if self.has_capability(Capability::HomebrewManage)
            && self.id != system_utilities::HOMEBREW_ID
        {
            return Err("Homebrew 能力仅供 Keyline-Homebrew 扩展使用。".into());
        }

        let mut unique_capabilities = BTreeSet::new();
        if self
            .capabilities
            .iter()
            .any(|capability| !unique_capabilities.insert(capability))
        {
            return Err("扩展的每项能力只能声明一次。".into());
        }
        if let Some(declaration) = &self.commands {
            if self.has_legacy_tools() {
                return Err("扩展不能同时声明共享命令和旧版 Agent 工具。".into());
            }
            declaration.validate(self)?;
        }
        if let Some(declaration) = &self.agent_tools {
            declaration.validate(self)?;
        }
        let Tool::Custom { entry, .. } = &self.tool;
        if !custom_views::html_path(entry) {
            return Err("扩展需要有效的 HTML 正文入口。".into());
        }
        Ok(())
    }
}

pub(super) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id.split('.').all(|segment| {
            !segment.is_empty()
                && segment.bytes().all(|byte| {
                    byte.is_ascii_lowercase()
                        || byte.is_ascii_digit()
                        || byte == b'_'
                        || byte == b'-'
                })
        })
}

fn valid_label(label: &str) -> bool {
    !label.trim().is_empty() && label.encode_utf16().count() <= 256
}

fn storage_root(app: &AppHandle) -> Result<PathBuf, String> {
    data_path(app, "keyline-extensions")
}

fn directory_exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() && !is_link(&metadata) => Ok(true),
        Ok(_) => Err("Keyline 扩展目录无效。".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(friendly(error)),
    }
}

fn package_directory(root: &Path, id: &str) -> PathBuf {
    // A prefix also avoids reserved Windows device names for short extension IDs.
    root.join(format!("extension-{id}"))
}

fn read_manifest(directory: &Path) -> Result<PackageManifest, String> {
    let manifest: PackageManifest = read_json(&directory.join(FILE_NAME), MANIFEST_LIMIT)
        .map_err(|error| format!("无法读取 {FILE_NAME}：{error}"))?;
    manifest.validate()?;
    if manifest.has_legacy_tools() {
        return Err("请在扩展清单中使用 commands 声明共享命令。".into());
    }
    Ok(manifest)
}

pub(super) fn has_manifest(directory: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(directory.join(FILE_NAME)) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(friendly(error)),
    }
}

fn read_installed(directory: &Path, expected: &str) -> Result<PackageManifest, String> {
    read_installation(directory, expected).map(|(_, manifest)| manifest)
}

pub(super) fn read_installation(
    directory: &Path,
    expected: &str,
) -> Result<(PathBuf, PackageManifest), String> {
    let install: BundleInstall =
        read_json(&directory.join(BUNDLE_INSTALL_NAME), BUNDLE_INSTALL_LIMIT)?;
    install.manifest.validate()?;
    if install.manifest.id != expected || !custom_views::bundle_name(&install.bundle) {
        return Err("扩展安装记录无效。".into());
    }
    let assets = directory.join(&install.bundle);
    if !directory_exists(&assets)? {
        return Err("扩展资源不存在。".into());
    }
    Ok((assets, install.manifest))
}

pub(super) fn installed_location(app: &AppHandle, id: &str) -> Result<Option<PathBuf>, String> {
    if !valid_id(id) {
        return Ok(None);
    }
    let root = storage_root(app)?;
    if !directory_exists(&root)? {
        return Ok(None);
    }
    let directory = package_directory(&root, id);
    Ok(directory_exists(&directory)?.then_some(directory))
}

pub(super) fn get(app: &AppHandle, id: &str) -> Result<Option<PackageManifest>, String> {
    installed_location(app, id)?
        .map(|directory| read_installed(&directory, id))
        .transpose()
}

pub(super) fn matcher_source(app: &AppHandle, id: &str) -> Result<Option<String>, String> {
    let Some(directory) = installed_location(app, id)? else {
        return Ok(None);
    };
    let (assets, manifest) = read_installation(&directory, id)?;
    manifest
        .matcher
        .as_deref()
        .map(|path| custom_views::read_matcher(&assets, path))
        .transpose()
}

pub(super) fn installed_manifests(
    app: &AppHandle,
) -> Result<Vec<(PathBuf, PackageManifest)>, String> {
    let root = storage_root(app)?;
    if !directory_exists(&root)? {
        return Ok(Vec::new());
    }
    let mut packages = fs::read_dir(&root)
        .map_err(friendly)?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let id = name.strip_prefix("extension-")?;
            let directory = entry.path();
            if !valid_id(id) || !directory_exists(&directory).ok()? {
                return None;
            }
            read_installation(&directory, id).ok()
        })
        .collect::<Vec<_>>();
    packages.sort_by(|(_, left), (_, right)| left.id.cmp(&right.id));
    Ok(packages)
}

pub(super) fn installed(app: &AppHandle) -> Result<Vec<InstalledPackage>, String> {
    Ok(installed_manifests(app)?
        .into_iter()
        .map(|(directory, manifest)| {
            let icon_data_url = manifest
                .icon
                .as_ref()
                .and_then(|path| icons::read_png(&directory, path).ok())
                .map(|png| icons::data_url(&png));
            InstalledPackage {
                manifest,
                icon_data_url,
            }
        })
        .collect())
}

fn install_bundle(
    directory: &Path,
    source: &Path,
    manifest: PackageManifest,
) -> Result<(), String> {
    let Tool::Custom { entry, .. } = &manifest.tool;
    let staging = custom_views::stage_bundle(source, directory, entry)?;
    if let Some(icon) = &manifest.icon {
        icons::read_png(staging.path(), icon)?;
    }
    if let Some(path) = &manifest.matcher {
        custom_views::read_matcher(staging.path(), path)?;
    }
    if let Some(declaration) = &manifest.commands {
        for command in &declaration.commands {
            if let Some(entry) = &command.entry {
                custom_views::read_command(staging.path(), entry, command.is_web())?;
            }
        }
    }
    let bundle = staging
        .path()
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("无法创建扩展资源目录。")?
        .to_owned();
    let record = BundleInstall { manifest, bundle };
    save_json(
        &directory.join(BUNDLE_INSTALL_NAME),
        &record,
        BUNDLE_INSTALL_LIMIT,
    )?;
    let _ = staging.keep();

    // The manifest is the commit point. Retired bundles can be removed after it is durable.
    custom_views::prune_bundles(directory, &record.bundle);
    Ok(())
}

pub(super) fn custom_asset_directory(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let directory = installed_location(app, id)?.ok_or("找不到自定义扩展。")?;
    read_installation(&directory, id).map(|(assets, _)| assets)
}

pub(super) fn import(app: &AppHandle, directory: &Path) -> Result<Imported, String> {
    if !directory_exists(directory)? {
        return Err("请选择 Keyline 扩展目录。".into());
    }
    let manifest = read_manifest(directory)?;
    if raycast::has_extension_id(app, &manifest.id)? {
        return Err(format!("扩展 ID {} 已被使用。", manifest.id));
    }
    let root = storage_root(app)?;
    if !directory_exists(&root)? {
        fs::create_dir_all(&root).map_err(friendly)?;
    }
    install_at(&root, directory, manifest)
}

fn install_at(root: &Path, source: &Path, manifest: PackageManifest) -> Result<Imported, String> {
    let destination = package_directory(root, &manifest.id);
    if !directory_exists(&destination)? {
        return install_new(root, source, manifest);
    }
    let title = manifest.title.clone();
    install_bundle(&destination, source, manifest)?;
    Ok(Imported { title, count: 1 })
}

fn install_new(root: &Path, source: &Path, manifest: PackageManifest) -> Result<Imported, String> {
    let destination = package_directory(root, &manifest.id);
    let title = manifest.title.clone();
    let staging = tempfile::tempdir_in(root).map_err(friendly)?;
    let package = staging.path().join("package");
    fs::create_dir(&package).map_err(friendly)?;
    install_bundle(&package, source, manifest)?;
    fs::rename(package, destination).map_err(friendly)?;
    Ok(Imported { title, count: 1 })
}

pub(super) fn uninstall(app: &AppHandle, id: &str) -> Result<bool, String> {
    if !valid_id(id) {
        return Ok(false);
    }
    let root = storage_root(app)?;
    let directory = package_directory(&root, id);
    if !directory_exists(&root)? || !directory_exists(&directory)? {
        return Ok(false);
    }
    let staging = tempfile::tempdir_in(&root).map_err(friendly)?;
    fs::rename(directory, staging.path().join("package")).map_err(friendly)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;

    fn manifest() -> Value {
        json!({
            "schemaVersion": 2,
            "id": "keyline.tool",
            "title": "Tool",
            "keywords": ["tool"],
            "capabilities": ["clipboard.writeText"],
            "search": { "layout": "comparison", "enterLabel": "Run" },
            "tool": { "type": "custom", "entry": "index.html" },
        })
    }

    #[test]
    fn only_enabled_context_consumers_contribute_inputs() {
        use crate::context::{ContextDemand, ContextField};
        let mut data = manifest();
        data["contextInputs"] = json!(["pointerColor", "pointerColor"]);
        let mut enabled = super::super::Enablement::new();
        let mut fields = ContextDemand::new();
        validate(data.clone()).unwrap().collect_context_inputs(&enabled, &mut fields);
        assert!(fields.is_empty()); // search-only
        data["matcher"] = json!("matcher.js");
        let consumer = validate(data).unwrap();
        enabled.insert(consumer.id.clone(), false);
        consumer.collect_context_inputs(&enabled, &mut fields);
        assert!(fields.is_empty());
        enabled.insert(consumer.id.clone(), true);
        consumer.collect_context_inputs(&enabled, &mut fields);
        assert_eq!(fields, [ContextField::PointerColor].into_iter().collect());
    }

    fn validate(value: Value) -> Result<PackageManifest, String> {
        let parsed: PackageManifest = serde_json::from_value(value).map_err(friendly)?;
        parsed.validate()?;
        Ok(parsed)
    }

    fn commands() -> Value {
        json!({
            "version": 1,
            "commands": [{
                "id": "test",
                "label": "Test",
                "description": "Example tool",
                "entry": "tool.js",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "required": [],
                    "additionalProperties": false,
                },
                "sideEffect": "none",
            }],
        })
    }

    #[test]
    fn validates_manual_commands_and_matcher_only_packages() {
        let value = manifest();
        let parsed = validate(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), value);

        let mut matcher = value;
        matcher.as_object_mut().unwrap().remove("search");
        assert!(validate(matcher.clone()).is_err());
        matcher["matcher"] = json!("assets/matcher.js");
        let parsed = validate(matcher.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), matcher);
    }

    #[test]
    fn rejects_legacy_schemas_and_fields() {
        for (key, value) in [
            ("schemaVersion", json!(1)),
            ("contextMenu", json!([])),
            ("tool", json!({"type": "qr"})),
            ("tool", json!({"type": "json"})),
            ("tool", json!({"type": "aiText"})),
            ("tool", json!({"type": "clipboardHistory"})),
            (
                "tool",
                json!({"type": "custom", "entry": "index.html", "inlineHeader": true}),
            ),
        ] {
            let mut source = manifest();
            source[key] = value;
            assert!(validate(source).is_err(), "{key}");
        }
        for field in [
            "matchInput",
            "matchTitle",
            "imageMatchTitle",
            "records",
            "fileQueries",
        ] {
            let mut source = manifest();
            source["search"][field] = json!("old field");
            assert!(validate(source).is_err(), "{field}");
        }
    }

    #[test]
    fn rejects_unsafe_paths_and_duplicate_capabilities() {
        for (key, value) in [
            ("id", json!("../tool")),
            ("icon", json!("assets/icon.png")),
            ("icon", json!("../icon.png")),
            ("matcher", json!("../matcher.js")),
            ("matcher", json!("assets/%2ematcher.js")),
            ("matcher", json!("assets/matcher.html")),
            ("tool", json!({"type": "custom", "entry": "../index.html"})),
            ("capabilities", json!(["clipboard.history"])),
            ("capabilities", json!(["hosts.manage"])),
            ("capabilities", json!(["mole.manage"])),
            ("capabilities", json!(["homebrew.manage"])),
            ("capabilities", json!(["clipboard.capture"])),
            (
                "capabilities",
                json!(["clipboard.capture", "clipboard.capture", "records"]),
            ),
        ] {
            let mut source = manifest();
            source[key] = value;
            assert!(validate(source).is_err(), "{key}");
        }

        let mut value = manifest();
        value["capabilities"] = json!([
            "ai.generateText",
            "clipboard.capture",
            "clipboard.writeText",
            "clipboard.writeImage",
            "screen.pickColor",
            "files.save",
            "files.search",
            "records",
        ]);
        let parsed = validate(value).unwrap();
        assert!(parsed.has_capability(Capability::ClipboardCapture));
        assert!(parsed.has_capability(Capability::AiGenerateText));
        assert!(parsed.has_capability(Capability::ScreenPickColor));
        assert!(parsed.has_capability(Capability::Records));
    }

    #[test]
    fn system_utility_capabilities_are_bound_to_extension_ids() {
        for (id, capability) in [
            (hosts::ID, "hosts.manage"),
            (system_utilities::MOLE_ID, "mole.manage"),
            (system_utilities::HOMEBREW_ID, "homebrew.manage"),
        ] {
            let mut source = manifest();
            source["id"] = json!(id);
            source["capabilities"] = json!([capability]);
            assert!(validate(source).is_ok(), "{id}");
        }
    }

    #[test]
    fn hosts_upgrade_uses_the_installed_manifest_and_retains_saved_records() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        let mut value = manifest();
        value["id"] = json!(hosts::ID);
        value["title"] = json!("Hosts");
        value["capabilities"] = json!(["hosts.manage", "records"]);
        fs::write(source.path().join("index.html"), "Hosts original").unwrap();
        install_at(root.path(), source.path(), validate(value.clone()).unwrap()).unwrap();
        let location = package_directory(root.path(), hosts::ID);
        let record = location.join(".records/saved-plan");
        fs::create_dir(record.parent().unwrap()).unwrap();
        fs::write(&record, "Existing plan").unwrap();
        let (original, old) = read_installation(&location, hosts::ID).unwrap();
        assert_eq!(old.title, "Hosts");

        value["title"] = json!("Hosts updated");
        fs::write(source.path().join("index.html"), "Hosts updated").unwrap();
        install_at(root.path(), source.path(), validate(value).unwrap()).unwrap();
        let (active, updated) = read_installation(&location, hosts::ID).unwrap();
        assert_eq!(updated.title, "Hosts updated");
        assert_eq!(
            fs::read_to_string(active.join("index.html")).unwrap(),
            "Hosts updated"
        );
        assert_eq!(fs::read_to_string(record).unwrap(), "Existing plan");
        assert!(!original.exists());
    }

    #[test]
    fn validates_shared_command_versions_paths_and_explicit_side_effect_capabilities() {
        let mut source = manifest();
        source["commands"] = commands();
        source["capabilities"] = json!([]);
        let parsed = validate(source.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), source);

        let declaration = source["commands"].clone();
        source["capabilities"] = json!(["agent.tools"]);
        assert!(validate(source.clone()).is_err());
        source["capabilities"] = json!([]);
        source["commands"]["version"] = json!(2);
        assert!(validate(source.clone()).is_err());
        source["commands"] = declaration.clone();
        source["commands"]["commands"][0]["entry"] = json!("assets/../other.js");
        assert!(validate(source.clone()).is_err());
        source["commands"] = declaration;
        source["commands"]["commands"][0]["sideEffect"] = json!("clipboard.writeText");
        assert!(validate(source.clone()).is_err());
        source["capabilities"] = json!(["clipboard.writeText"]);
        assert!(validate(source).is_ok());
    }

    #[test]
    fn retains_existing_agent_tools_but_new_imports_require_shared_commands() {
        let mut legacy = manifest();
        legacy["capabilities"] = json!(["agent.tools"]);
        legacy["agentTools"] = json!({ "version": 1, "tools": commands()["commands"] });
        let fixtures = tempfile::tempdir().unwrap();
        let root = fixtures.path();
        fs::write(root.join(FILE_NAME), serde_json::to_vec(&legacy).unwrap()).unwrap();
        assert!(read_manifest(root).err().unwrap().contains("commands"));
        let bundle = "view-RjF53xEMmrft";
        fs::create_dir(root.join(bundle)).unwrap();
        fs::write(
            root.join(BUNDLE_INSTALL_NAME),
            serde_json::to_vec(&json!({
                "manifest": legacy, "bundle": bundle,
            }))
            .unwrap(),
        )
        .unwrap();
        let (_, installed) = read_installation(root, "keyline.tool").unwrap();
        assert!(installed.commands.is_none());
        assert_eq!(installed.agent_tools.unwrap().tools.len(), 1);
    }

    #[test]
    fn same_id_import_keeps_records_and_publishes_only_complete_bundles() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        let destination = package_directory(root.path(), "keyline.tool");
        fs::create_dir_all(destination.join(".records")).unwrap();
        fs::write(destination.join(".records/example"), "Saved record").unwrap();
        // Reimport only needs a valid incoming package and a safe destination directory.
        fs::write(destination.join(BUNDLE_INSTALL_NAME), "Previous format").unwrap();
        assert!(read_installation(&destination, "keyline.tool").is_err());

        let mut package = manifest();
        package["matcher"] = json!("matcher.js");
        let install = || {
            let mut legacy = package.clone();
            legacy["tool"]["toolbar"] = json!("toolbar.html");
            install_at(
                root.path(),
                source.path(),
                validate(legacy).unwrap(),
            )
        };
        let entry = source.path().join("index.html");
        let matcher = source.path().join("matcher.js");
        fs::write(&entry, "first").unwrap();
        fs::write(&matcher, "registerMatcher(() => []);").unwrap();
        install().unwrap();
        let (first, installed) = read_installation(&destination, "keyline.tool").unwrap();
        assert_eq!(serde_json::to_value(installed).unwrap(), package);

        let install_record = destination.join(BUNDLE_INSTALL_NAME);
        let mut record: Value = read_json(&install_record, BUNDLE_INSTALL_LIMIT).unwrap();
        record["manifest"]["tool"]["toolbar"] = json!("toolbar.html");
        save_json(&install_record, &record, BUNDLE_INSTALL_LIMIT).unwrap();
        let (active, legacy_installed) = read_installation(&destination, "keyline.tool").unwrap();
        assert_eq!(active, first);
        assert_eq!(serde_json::to_value(legacy_installed).unwrap(), package);

        fs::remove_file(&entry).unwrap();
        assert!(install().is_err());
        assert_eq!(
            read_installation(&destination, "keyline.tool").unwrap().0,
            first
        );

        fs::write(&entry, "updated").unwrap();
        fs::write(&matcher, [0xff]).unwrap();
        assert!(install().is_err());
        assert_eq!(
            read_installation(&destination, "keyline.tool").unwrap().0,
            first
        );

        fs::write(&matcher, "registerMatcher(() => []);").unwrap();
        install().unwrap();
        let (current, _) = read_installation(&destination, "keyline.tool").unwrap();
        assert_ne!(first, current);
        assert!(!first.exists());
        assert_eq!(
            fs::read_to_string(current.join("index.html")).unwrap(),
            "updated"
        );
        assert_eq!(
            fs::read_to_string(destination.join(".records/example")).unwrap(),
            "Saved record"
        );
        assert!(!current.join(".records").exists());

        package["capabilities"] = json!([]);
        package["commands"] = commands();
        assert!(install_at(
            root.path(),
            source.path(),
            validate(package.clone()).unwrap()
        )
        .is_err());
        assert_eq!(
            read_installation(&destination, "keyline.tool").unwrap().0,
            current
        );
        fs::write(
            source.path().join("tool.js"),
            "globalThis.keylineCommand = () => ({ output: true });",
        )
        .unwrap();
        install_at(root.path(), source.path(), validate(package).unwrap()).unwrap();
        let (active, installed) = read_installation(&destination, "keyline.tool").unwrap();
        assert!(active.join("tool.js").exists());
        assert_eq!(installed.commands.unwrap().commands.len(), 1);
    }
}
