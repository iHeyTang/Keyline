use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Manager, WebviewWindow};

use super::{
    check_tool_capability, extension_job, files, friendly, packages, read_json, save_json,
    ToolCapability,
};

const STATE_LIMIT: u64 = 128 * 1024;
const MAX_FOLDERS: usize = 16;
const MAX_RESULTS: usize = 50;

#[derive(Default, Deserialize, Serialize)]
struct Folders {
    roots: Vec<PathBuf>,
    recent: BTreeMap<PathBuf, u64>,
}

fn read_folders(path: &Path) -> Result<Folders, String> {
    match fs::symlink_metadata(path) {
        Ok(info) if info.is_file() && !super::is_link(&info) => read_json(path, STATE_LIMIT),
        Ok(_) => Err("文件搜索设置无效。".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Folders::default()),
        Err(error) => Err(friendly(error)),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalPath {
    path: String,
    name: String,
    is_directory: bool,
    opened_at: Option<u64>,
}

fn describe(path: &Path, recent: &BTreeMap<PathBuf, u64>) -> Option<LocalPath> {
    let session_path = path.to_str()?.to_owned();
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(&session_path)
        .to_owned();
    Some(LocalPath {
        path: session_path,
        name,
        is_directory: path.is_dir(),
        opened_at: recent.get(path).copied(),
    })
}

fn under_root(roots: &[PathBuf], path: &Path) -> Option<PathBuf> {
    let path = path.canonicalize().ok()?;
    roots
        .iter()
        .any(|root| path.starts_with(root))
        .then_some(path)
}

fn score(path: &Path, query: &str) -> u8 {
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    if name == query {
        4
    } else if name.starts_with(query) {
        3
    } else if name.contains(query) {
        2
    } else if query.split_whitespace().all(|word| name.contains(word)) {
        1
    } else {
        0
    }
}

fn scan(root: &Path, query: &str, deadline: Instant, output: &mut Vec<PathBuf>) {
    let mut pending = vec![root.to_owned()];
    let mut scanned = 0;
    while let Some(directory) = pending.pop() {
        let Ok(items) = fs::read_dir(directory) else {
            continue;
        };
        for entry in items.flatten() {
            scanned += 1;
            if Instant::now() >= deadline || scanned > 25_000 || output.len() >= 256 {
                return;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if !kind.is_file() && !kind.is_dir() {
                continue;
            }
            let path = entry.path();
            if score(&path, query) > 0 {
                output.push(path.clone());
            }
            if kind.is_dir()
                && !matches!(
                    entry.file_name().to_str(),
                    Some(".git" | "node_modules" | "target" | ".cache")
                )
                && !entry.file_name().to_string_lossy().starts_with('.')
            {
                pending.push(path);
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn spotlight(root: &Path, query: &str, remaining: Duration) -> Vec<PathBuf> {
    use std::io::{Read, Seek, SeekFrom};
    use std::os::unix::ffi::OsStringExt;
    let Ok(mut capture) = tempfile::tempfile() else {
        return Vec::new();
    };
    let Ok(destination) = capture.try_clone() else {
        return Vec::new();
    };
    let Ok(mut child) = Command::new("/usr/bin/mdfind")
        .args(["-0", "-onlyin"])
        .arg(root)
        .args(["-name", query])
        .stdout(destination)
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return Vec::new();
    };
    let deadline = Instant::now() + remaining.min(Duration::from_millis(180));
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }
    let mut bytes = Vec::new();
    if capture.seek(SeekFrom::Start(0)).is_err()
        || capture.take(1024 * 1024).read_to_end(&mut bytes).is_err()
    {
        return Vec::new();
    }
    bytes
        .split(|&value| value == 0)
        .filter(|path| !path.is_empty())
        .take(512)
        .map(|path| PathBuf::from(std::ffi::OsString::from_vec(path.to_vec())))
        .collect()
}

fn search(state: &Folders, query: &str) -> Vec<LocalPath> {
    let query = query.trim().to_lowercase();
    if query.is_empty() || query.len() > 160 {
        return Vec::new();
    }
    let deadline = Instant::now() + Duration::from_millis(550);
    let mut paths = Vec::new();
    for root in &state.roots {
        if Instant::now() >= deadline || paths.len() >= 256 {
            break;
        }
        #[cfg(target_os = "macos")]
        {
            let indexed = spotlight(
                root,
                &query,
                deadline.saturating_duration_since(Instant::now()),
            );
            let before = paths.len();
            paths.extend(indexed.into_iter().filter(|path| score(path, &query) > 0));
            if paths.len() > before {
                continue;
            }
        }
        scan(root, &query, deadline, &mut paths);
    }
    let mut paths = paths
        .into_iter()
        .filter_map(|path| under_root(&state.roots, &path))
        .collect::<Vec<_>>();
    paths.sort();
    paths.dedup();
    paths.sort_by(|a, b| {
        score(b, &query)
            .cmp(&score(a, &query))
            .then_with(|| state.recent.get(b).cmp(&state.recent.get(a)))
            .then_with(|| a.as_os_str().len().cmp(&b.as_os_str().len()))
            .then_with(|| a.cmp(b))
    });
    paths
        .iter()
        .take(MAX_RESULTS)
        .filter_map(|path| describe(path, &state.recent))
        .collect()
}

#[cfg(target_os = "windows")]
fn spawn(mut command: Command) -> Result<(), String> {
    let mut child = command.spawn().map_err(friendly)?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

fn open_path(path: &Path, mode: &str) -> Result<(), String> {
    let directory = if path.is_dir() {
        path
    } else {
        path.parent().ok_or("找不到所在目录。")?
    };
    if mode == "open" && !path.is_dir() {
        let extension = path
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !matches!(
            extension.as_str(),
            "txt"
                | "md"
                | "pdf"
                | "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "webp"
                | "heic"
                | "svg"
                | "mp4"
                | "mov"
                | "mp3"
                | "wav"
                | "csv"
                | "doc"
                | "docx"
                | "xls"
                | "xlsx"
                | "ppt"
                | "pptx"
                | "json"
                | "html"
                | "css"
                | "ts"
                | "tsx"
                | "rs"
                | "swift"
                | "go"
                | "toml"
                | "yaml"
                | "yml"
                | "zip"
        ) {
            return Err("请用「定位」打开这个文件所在目录。".into());
        }
    }
    #[cfg(target_os = "macos")]
    {
        let mut command = Command::new("/usr/bin/open");
        match mode {
            "open" if path.is_dir() => {
                command.args(["-a", "Finder"]).arg(path);
            }
            "open" => {
                command.arg(path);
            }
            "reveal" => {
                command.arg("-R").arg(path);
            }
            "terminal" => {
                command.args(["-a", "Terminal"]).arg(directory);
            }
            "editor" => {
                let editor = [
                    "/Applications/Visual Studio Code.app",
                    "/Applications/Cursor.app",
                ]
                .into_iter()
                .find(|name| Path::new(name).is_dir())
                .ok_or("请安装 VS Code 或 Cursor。")?;
                command.args(["-a", editor]).arg(directory);
            }
            _ => return Err("未知文件操作。".into()),
        }
        let result = command.status().map_err(friendly)?;
        if result.success() {
            Ok(())
        } else {
            Err("无法打开所选文件或项目。".into())
        }
    }
    #[cfg(target_os = "windows")]
    {
        match mode {
            "open" => crate::platform::open_app(path),
            "reveal" => crate::platform::open_app(directory),
            "terminal" => {
                let mut command = Command::new("wt.exe");
                command.arg("-d").arg(directory);
                spawn(command)
            }
            "editor" => {
                let mut command = Command::new("code.exe");
                command.arg(directory);
                spawn(command)
            }
            _ => Err("未知文件操作。".into()),
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (path, directory, mode);
        Err("当前平台未提供此文件操作。".into())
    }
}

fn store(app: &tauri::AppHandle, id: &str) -> Result<PathBuf, String> {
    check_tool_capability(app, id, ToolCapability::FilesSearch)?;
    Ok(packages::installed_location(app, id)?
        .ok_or("找不到已安装的扩展。")?
        .join("local-files.json"))
}

#[tauri::command]
pub async fn extension_choose_folder(
    window: WebviewWindow,
    extension_id: String,
) -> Result<Option<LocalPath>, String> {
    if !super::allows_extension(&window, &extension_id) {
        return Err("此窗口无法选择目录。".into());
    }
    let slot = files::window_slot(window.label()).ok_or("此窗口无法选择目录。")?;
    let app = window.app_handle().clone();
    let checked_id = extension_id.clone();
    extension_job(app.clone(), move |app| store(app, &checked_id)).await?;
    let chosen = tauri::async_runtime::spawn_blocking(move || {
        let app = window.app_handle();
        let state = app.state::<files::FileSaveState>();
        let _dialog = state.begin(slot)?;
        files::pick_folder(&window, "添加文件搜索目录")
    })
    .await
    .map_err(friendly)??;
    let Some(chosen) = chosen else {
        return Ok(None);
    };
    extension_job(app, move |app| {
        let path = store(app, &extension_id)?;
        let mut state = read_folders(&path)?;
        let chosen = chosen.canonicalize().map_err(friendly)?;
        if !chosen.is_dir() {
            return Err("请选择文件夹。".into());
        }
        if !state.roots.contains(&chosen) {
            if state.roots.len() >= MAX_FOLDERS {
                return Err("已达到搜索目录上限。".into());
            }
            state.roots.push(chosen.clone());
            save_json(&path, &state, STATE_LIMIT)?;
        }
        Ok(describe(&chosen, &state.recent))
    })
    .await
}

#[tauri::command]
pub async fn extension_local_files(
    window: WebviewWindow,
    extension_id: String,
    operation: String,
    path: Option<String>,
    query: Option<String>,
    mode: Option<String>,
) -> Result<Value, String> {
    if !super::allows_extension(&window, &extension_id) {
        return Err("此窗口无法查询本地文件。".into());
    }
    let app = window.app_handle().clone();
    let id = extension_id.clone();
    let state = extension_job(app.clone(), move |app| {
        let location = store(app, &id)?;
        let mut state = read_folders(&location)?;
        if operation == "removeFolder" {
            let path = path.as_deref().ok_or("请选择要移除的目录。")?;
            state.roots.retain(|root| root != Path::new(path));
            state
                .recent
                .retain(|entry, _| state.roots.iter().any(|root| entry.starts_with(root)));
            save_json(&location, &state, STATE_LIMIT)?;
            return Ok(Work::Done(Value::Null));
        }
        match operation.as_str() {
            "listFolders" => Ok(Work::Done(json!(state
                .roots
                .iter()
                .filter_map(|path| describe(path, &state.recent))
                .collect::<Vec<_>>()))),
            "search" => Ok(Work::Search(state, query.unwrap_or_default())),
            "open" => {
                let path = path
                    .as_deref()
                    .and_then(|path| under_root(&state.roots, Path::new(path)))
                    .ok_or("这个路径已不存在或超出搜索范围。")?;
                Ok(Work::Open(path, mode.unwrap_or_else(|| "open".into())))
            }
            _ => Err("未知文件操作。".into()),
        }
    })
    .await?;
    match state {
        Work::Done(value) => Ok(value),
        Work::Search(state, query) => {
            tauri::async_runtime::spawn_blocking(move || json!(search(&state, &query)))
                .await
                .map_err(friendly)
        }
        Work::Open(path, mode) => {
            let opened = path.clone();
            tauri::async_runtime::spawn_blocking(move || open_path(&path, &mode))
                .await
                .map_err(friendly)??;
            extension_job(app, move |app| {
                let location = store(app, &extension_id)?;
                let mut state = read_folders(&location)?;
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_or(0, |time| time.as_millis() as u64);
                if let Some(root) = state
                    .roots
                    .iter()
                    .filter(|root| opened.starts_with(root))
                    .max_by_key(|root| root.as_os_str().len())
                {
                    state.recent.insert(root.clone(), now);
                    save_json(&location, &state, STATE_LIMIT)?;
                }
                Ok(Value::Null)
            })
            .await?;
            crate::launcher::close_panel(&window, false).map_err(friendly)?;
            Ok(Value::Null)
        }
    }
}

enum Work {
    Done(Value),
    Search(Folders, String),
    Open(PathBuf, String),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranks_names_and_limits_search_to_selected_folders() {
        let sandbox = tempfile::tempdir().unwrap();
        let selected = sandbox.path().join("selected");
        let other = sandbox.path().join("other");
        fs::create_dir(&selected).unwrap();
        fs::create_dir(&other).unwrap();
        fs::write(selected.join("会议纪要"), "notes").unwrap();
        fs::write(selected.join("会议纪要-归档.txt"), "notes").unwrap();
        fs::write(other.join("会议纪要"), "out of scope").unwrap();
        let state = Folders {
            roots: vec![selected.canonicalize().unwrap()],
            ..Default::default()
        };
        let mut found = Vec::new();
        scan(
            &selected,
            "会议纪要",
            Instant::now() + Duration::from_secs(1),
            &mut found,
        );
        found.sort_by_key(|item| std::cmp::Reverse(score(item, "会议纪要")));
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].file_name().unwrap(), "会议纪要");
        assert!(under_root(&state.roots, &found[0]).is_some());
        assert!(under_root(&state.roots, &other.join("会议纪要")).is_none());
        let results = search(&state, "会议纪要");
        assert!(results.iter().any(|item| item.name == "会议纪要"));
        assert!(results
            .iter()
            .all(|item| Path::new(&item.path).starts_with(&state.roots[0])));
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_cannot_extend_the_authorized_search_scope() {
        let sandbox = tempfile::tempdir().unwrap();
        let selected = sandbox.path().join("selected");
        let private = sandbox.path().join("other.txt");
        fs::create_dir(&selected).unwrap();
        fs::write(&private, "other").unwrap();
        let link = selected.join("shortcut.txt");
        std::os::unix::fs::symlink(&private, &link).unwrap();
        assert!(under_root(&[selected.canonicalize().unwrap()], &link).is_none());
    }
}
