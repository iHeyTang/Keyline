use std::{
    collections::BTreeSet,
    fs, io,
    path::{Path, PathBuf},
};

use tauri::{path::BaseDirectory, AppHandle, Manager};

use super::{
    data_path, directory_exists, friendly, install_new, is_link, package_directory, raycast,
    read_json, read_manifest, save_json, storage_root, Imported,
};

const RESOURCE_DIRECTORY: &str = "bundled-extensions";
const RECEIPTS_FILE: &str = "bundled-extension-receipts.json";
const RECEIPTS_LIMIT: u64 = 512 * 1024;

fn read_receipts(path: &Path) -> Result<BTreeSet<String>, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => read_json(path, RECEIPTS_LIMIT),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(BTreeSet::new()),
        Err(error) => Err(friendly(error)),
    }
}

struct Installer<'a> {
    root: &'a Path,
    receipt_path: &'a Path,
    receipts: BTreeSet<String>,
}

impl Installer<'_> {
    fn install_next(
        &mut self,
        source: &Path,
        is_other_installation: &impl Fn(&str) -> Result<bool, String>,
    ) -> Result<Option<Imported>, String> {
        let manifest = read_manifest(source)?;
        let id = manifest.id.clone();
        if self.receipts.contains(&id) {
            return Ok(None);
        }
        let occupied =
            directory_exists(&package_directory(self.root, &id))? || is_other_installation(&id)?;
        if !occupied && !directory_exists(self.root)? {
            fs::create_dir_all(self.root).map_err(friendly)?;
        }

        // Persist before publishing so a user can uninstall immediately after import.
        // Also claim already-installed IDs so their later uninstall remains respected.
        self.receipts.insert(id.clone());
        if let Err(error) = save_json(self.receipt_path, &self.receipts, RECEIPTS_LIMIT) {
            self.receipts.remove(&id);
            return Err(error);
        }
        if occupied {
            return Ok(None);
        }
        match install_new(self.root, source, manifest) {
            Ok(imported) => Ok(Some(imported)),
            Err(error) => {
                self.receipts.remove(&id);
                save_json(self.receipt_path, &self.receipts, RECEIPTS_LIMIT)
                    .map_err(|receipt| format!("{error}；无法撤销安装记录：{receipt}"))?;
                Err(error)
            }
        }
    }
}

fn install_from(
    directory: &Path,
    root: &Path,
    receipt_path: &Path,
    is_other_installation: impl Fn(&str) -> Result<bool, String>,
) -> Result<bool, String> {
    if !directory_exists(directory)? {
        return Ok(false);
    }
    directory_exists(root)?;
    let mut candidates = fs::read_dir(directory)
        .map_err(friendly)?
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<Result<Vec<PathBuf>, _>>()
        .map_err(friendly)?;
    candidates.sort();
    let mut installer = Installer {
        root,
        receipt_path,
        receipts: read_receipts(receipt_path)?,
    };
    let mut imported = false;
    for source in candidates {
        let metadata = fs::symlink_metadata(&source).map_err(friendly)?;
        if !metadata.is_dir() || is_link(&metadata) {
            continue;
        }
        match installer.install_next(&source, &is_other_installation) {
            Ok(Some(package)) => {
                imported = true;
                println!("已导入 {}。", package.title);
            }
            Ok(None) => {}
            Err(error) => eprintln!("无法导入随应用提供的扩展 {}：{error}", source.display()),
        }
    }
    Ok(imported)
}

pub(crate) fn install(app: &AppHandle) -> Result<bool, String> {
    let directory = app
        .path()
        .resolve(RESOURCE_DIRECTORY, BaseDirectory::Resource)
        .map_err(friendly)?;
    let root = storage_root(app)?;
    let receipt = data_path(app, RECEIPTS_FILE)?;
    let installed_elsewhere = |id: &str| raycast::has_extension_id(app, id);
    install_from(&directory, &root, &receipt, installed_elsewhere)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn write_package(source: &Path, id: &str, text: &str) {
        fs::create_dir_all(source).unwrap();
        fs::write(source.join("index.html"), text).unwrap();
        fs::write(
            source.join("keyline-extension.json"),
            json!({
                "schemaVersion": 2,
                "id": id,
                "title": id,
                "keywords": [],
                "capabilities": [],
                "search": {"layout": "result", "enterLabel": "Open"},
                "tool": {"type": "custom", "entry": "index.html"},
            })
            .to_string(),
        )
        .unwrap();
    }

    #[test]
    fn installs_new_packages_once_and_respects_existing_packages() {
        let fixture = tempfile::tempdir().unwrap();
        let resource = fixture.path().join("resource");
        let root = fixture.path().join("installed");
        let receipts = fixture.path().join("seen.json");
        fs::create_dir(&root).unwrap();
        let import = || install_from(&resource, &root, &receipts, |id| Ok(id == "test.raycast"));
        assert!(!import().unwrap());
        assert!(!receipts.exists());

        let old = package_directory(&root, "test.existing");
        fs::create_dir(&old).unwrap();
        fs::write(old.join("existing-data"), "Original").unwrap();
        write_package(&resource.join("existing"), "test.existing", "Ignored");
        write_package(&resource.join("new"), "test.new", "Bundled");
        write_package(&resource.join("other"), "test.raycast", "Ignored");
        assert!(import().unwrap());
        assert!(!import().unwrap());
        assert_eq!(
            fs::read_to_string(old.join("existing-data")).unwrap(),
            "Original"
        );
        assert!(!old.join("custom-install.json").exists());
        assert!(!package_directory(&root, "test.raycast").exists());
        assert_eq!(read_receipts(&receipts).unwrap().len(), 3);

        fs::remove_dir_all(&old).unwrap();
        let published = package_directory(&root, "test.new");
        assert!(published.join("custom-install.json").is_file());
        fs::remove_dir_all(&published).unwrap();
        assert!(!import().unwrap());
        assert!(!old.exists() && !published.exists());
    }

    #[test]
    fn retries_failed_import_without_an_install_receipt() {
        let fixture = tempfile::tempdir().unwrap();
        let resource = fixture.path().join("resource");
        let root = fixture.path().join("installed");
        let receipts = fixture.path().join("seen.json");
        let package = resource.join("new");
        write_package(&package, "test.new", "Bundled");
        fs::remove_file(package.join("index.html")).unwrap();
        let import = || install_from(&resource, &root, &receipts, |_| Ok(false));
        assert!(!import().unwrap());
        assert!(read_receipts(&receipts).unwrap().is_empty());
        fs::write(package.join("index.html"), "Bundled").unwrap();
        assert!(import().unwrap());
    }
}
