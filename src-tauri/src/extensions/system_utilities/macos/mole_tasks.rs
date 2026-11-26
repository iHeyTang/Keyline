use super::{
    capture_until, capture_with_stdin, check_tool_capability, configure, confirm, friendly,
    mole_installation, mole_path, mole_process, mole_uninstall, mole_version, Captured, MoleTask,
    ToolCapability, INVENTORY_LIMIT, LOG_LIMIT, MOLE_ID, MOLE_SCAN_TIMEOUT, PREVIEW_TTL,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    io::{Seek, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::Instant,
};
use tauri::{AppHandle, Manager, WebviewWindow};
use uuid::Uuid;

use crate::platform::{self, AppEntry};

static PLAN: Mutex<Option<Plan>> = Mutex::new(None);

struct Plan {
    token: String,
    task: MoleTask,
    target: Option<Target>,
    uninstall_review: Option<mole_uninstall::ReviewedUninstall>,
    executable: PathBuf,
    version: String,
    created: Instant,
}

struct Target {
    path: PathBuf,
    identity: Identity,
    app_name: Option<String>,
}

#[derive(PartialEq)]
struct Identity(u64, u64, u64, i64, i64);
impl Identity {
    fn read(path: &Path, directory: bool) -> Result<Self, String> {
        let metadata = fs::symlink_metadata(path).map_err(friendly)?;
        if path.canonicalize().map_err(friendly)? != path
            || (directory && !metadata.is_dir())
            || (!directory && !metadata.is_file())
        {
            return Err("文件位置或类型已变化，请重新加载列表。".into());
        }
        Ok(Self(
            metadata.dev(),
            metadata.ino(),
            metadata.size(),
            metadata.mtime(),
            metadata.mtime_nsec(),
        ))
    }
}

#[derive(Deserialize)]
struct App {
    name: String,
    path: PathBuf,
}

fn uninstall_apps(executable: &Path) -> Result<Vec<App>, String> {
    // Use Mole's own application discovery and name normalization. Source
    // detection belongs to the real, targeted uninstall preview and execution.
    let command = match mole_script(executable, "uninstall.sh", |body| {
        body.contains("uninstall_list_apps()")
            && body
                .lines()
                .any(|line| line.trim() == r#"[[ "${BASH_SOURCE[0]}" != "$0" ]] || main "$@""#)
    }) {
        Some(script) => source_command(
            r#"source "$1" && { get_brew_cask_name() { return 1; }; uninstall_list_apps; }"#,
            &script,
        ),
        None => mole_process(executable, &["uninstall", "--list"]),
    };
    let mut command = command;
    command.env("MO_NO_OPLOG", "1");
    let output = capture_until(command, INVENTORY_LIMIT, Some(MOLE_SCAN_TIMEOUT))?
        .require_success("读取应用列表")?;
    serde_json::from_str(&output.stdout).map_err(|_| "当前 Mole 未返回可用的应用列表。".into())
}

fn mole_script(
    executable: &Path,
    name: &str,
    can_source: impl Fn(&str) -> bool,
) -> Option<PathBuf> {
    let real = executable.canonicalize().ok()?;
    let root = real.parent()?.parent()?;
    [
        root.join("libexec/bin").join(name),
        root.join("bin").join(name),
    ]
    .into_iter()
    .find(|path| fs::read_to_string(path).is_ok_and(|body| can_source(&body)))
}

pub(super) fn source_command(script: &str, path: &Path) -> Command {
    let mut command = Command::new("/bin/bash");
    configure(&mut command);
    command.env("PATH", mole_path()).env_remove("MOLE_DRY_RUN");
    command.args(["-c", script, "keyline-mole"]).arg(path);
    command
}

fn installer_command(
    executable: &Path,
    script: &str,
    target: Option<&Path>,
) -> Result<Command, String> {
    let path = mole_script(executable, "installer.sh", |body| {
        body.contains("scan_all_installers()")
            && body.contains("if [[ \"${MOLE_TEST_MODE:-0}\" != \"1\" ]]; then")
    })
    .ok_or("当前 Mole 安装不支持图形化安装包扫描。")?;
    let mut command = source_command(script, &path);
    if let Some(target) = target {
        command.arg(target);
    }
    Ok(command)
}

fn is_installer(path: &Path) -> bool {
    path.is_absolute()
        && matches!(
            path.extension().and_then(|value| value.to_str()),
            Some("dmg" | "pkg" | "mpkg" | "iso" | "xip" | "zip")
        )
}

fn installers(executable: &Path) -> Result<Vec<(PathBuf, Identity)>, String> {
    // Mole exposes its scanner separately from the menu. Guard the source file
    // before loading it so this path never enters the interactive main function.
    let command = installer_command(
        executable,
        "MOLE_TEST_MODE=1; source \"$1\"; scan_all_installers",
        None,
    )?;
    let output = capture_until(command, INVENTORY_LIMIT, Some(MOLE_SCAN_TIMEOUT))?
        .require_success("扫描安装包")?;
    let mut paths: Vec<_> = output
        .stdout
        .lines()
        .map(PathBuf::from)
        .filter(|path| is_installer(path))
        .collect();
    paths.sort_unstable();
    paths.dedup();
    Ok(paths
        .into_iter()
        .filter_map(|path| {
            let identity = Identity::read(&path, false).ok()?;
            Some((path, identity))
        })
        .collect())
}

fn application_rows(entries: &[AppEntry]) -> Value {
    Value::Array(
        entries
            .iter()
            .filter(|app| !app.target.starts_with("/System"))
            .map(|app| json!({ "name": app.name, "path": app.target, "iconDataUrl": app.icon }))
            .collect(),
    )
}

pub(super) fn inventory(app: &AppHandle, task: MoleTask, refresh: bool) -> Result<Value, String> {
    match task {
        MoleTask::Uninstall if refresh => {
            let mut entries = platform::list_apps()?;
            entries.sort_by_cached_key(|entry| entry.name.to_lowercase());
            Ok(application_rows(&entries))
        }
        MoleTask::Uninstall => crate::launcher::read_application_catalog(app, application_rows),
        MoleTask::Installer => {
            let (executable, _) = mole_installation().ok_or("请先安装 Mole。")?;
            let rows: Vec<_> = installers(&executable)?.into_iter().map(|(path, identity)| {
                json!({ "name": path.file_name(), "path": path, "bytes": identity.2 })
            }).collect();
            Ok(Value::Array(rows))
        }
        _ => Err("此工具没有可选项目列表。".into()),
    }
}

fn uninstall_target(executable: &Path, path: &Path) -> Result<Target, String> {
    let inventory = uninstall_apps(executable)?;
    let app = inventory
        .iter()
        .find(|app| app.path == path)
        .ok_or("应用已变化，请重新加载列表。")?;
    let name = &app.name;
    let matches = inventory
        .iter()
        .filter(|app| {
            app.name.eq_ignore_ascii_case(name)
                || app
                    .path
                    .file_stem()
                    .and_then(|stem| stem.to_str())
                    .is_some_and(|stem| stem.eq_ignore_ascii_case(name))
        })
        .count();
    if name.is_empty()
        || name.starts_with('-')
        || name.chars().any(|c| c.is_control() || "\\*?[".contains(c))
        || matches != 1
    {
        return Err("Mole 无法唯一识别这个应用，请检查应用列表。".into());
    }
    Ok(Target {
        path: path.into(),
        identity: Identity::read(path, true)?,
        app_name: Some(name.clone()),
    })
}

fn uninstall(executable: &Path, name: &str, preview: bool) -> Result<Captured, String> {
    let mut args = vec!["uninstall"];
    if preview {
        args.push("--dry-run");
    }
    args.push(name);
    let mut confirmation = tempfile::tempfile().map_err(friendly)?;
    confirmation.write_all(b"y\n").map_err(friendly)?;
    confirmation.rewind().map_err(friendly)?;
    let mut command = mole_process(executable, &args);
    command.env("MOLE_DELETE_MODE", "trash");
    capture_with_stdin(
        command,
        LOG_LIMIT,
        preview.then_some(MOLE_SCAN_TIMEOUT),
        Stdio::from(confirmation),
    )
}

pub(super) fn preview(task: MoleTask, target: Option<&str>) -> Result<Value, String> {
    *PLAN.lock().map_err(friendly)? = None;
    let (executable, version) = mole_installation().ok_or("请先安装 Mole。")?;
    let mut uninstall_review = None;
    let (selected, output) = match (task, target.map(Path::new)) {
        (MoleTask::Uninstall, Some(path)) => {
            if let Some(script) = mole_uninstall::supported_script(&executable) {
                let identity = Identity::read(path, true)?;
                let (output, review) = mole_uninstall::preview(&script, path)?;
                if Identity::read(path, true)? != identity {
                    return Err("应用在检查时发生变化，请重新打开清单。".into());
                }
                uninstall_review = Some(review);
                (
                    Some(Target {
                        path: path.into(),
                        identity,
                        app_name: None,
                    }),
                    output.log(),
                )
            } else {
                let target = uninstall_target(&executable, path)?;
                let output = uninstall(&executable, target.app_name.as_deref().unwrap(), true)?
                    .require_success("读取卸载清单")?
                    .log();
                (Some(target), output)
            }
        }
        (MoleTask::Installer, Some(path)) => {
            let (_, identity) = installers(&executable)?
                .into_iter()
                .find(|(candidate, _)| candidate == path)
                .ok_or("安装包已变化，请重新扫描。")?;
            let output = format!("{}\n{} 字节", path.display(), identity.2);
            (
                Some(Target {
                    path: path.into(),
                    identity,
                    app_name: None,
                }),
                output,
            )
        }
        (MoleTask::Purge | MoleTask::Optimize, None) => {
            let operation = if task == MoleTask::Purge {
                "purge"
            } else {
                "optimize"
            };
            let report = capture_until(
                mole_process(&executable, &[operation, "--dry-run"]),
                LOG_LIMIT,
                Some(MOLE_SCAN_TIMEOUT),
            )?;
            (None, report.require_success("预览维护操作")?.log())
        }
        _ => return Err("请选择一个有效项目。".into()),
    };
    if output.is_empty() {
        return Err("Mole 未返回预览结果。".into());
    }
    let token = Uuid::new_v4().to_string();
    let mut response = json!({ "token": token, "output": output });
    if let Some(review) = &uninstall_review {
        response["uninstall"] = json!(review.details);
    }
    *PLAN.lock().map_err(friendly)? = Some(Plan {
        token,
        task,
        target: selected,
        uninstall_review,
        executable,
        version,
        created: Instant::now(),
    });
    Ok(response)
}

pub(super) fn apply(window: &WebviewWindow, token: &str) -> Result<Value, String> {
    let mut plan = PLAN.lock().map_err(friendly)?;
    let expired = "预览已失效，请重新预览。";
    let valid = plan
        .as_ref()
        .filter(|plan| plan.token == token && plan.created.elapsed() < PREVIEW_TTL)
        .ok_or(expired)?;
    let (title, description) = match valid.task {
        MoleTask::Uninstall => (
            "卸载应用？",
            format!(
                "Mole 会将应用和找到的残留文件移到废纸篓。\n\n{}",
                valid.target.as_ref().unwrap().path.display()
            ),
        ),
        MoleTask::Installer => (
            "将安装包移到废纸篓？",
            valid.target.as_ref().unwrap().path.display().to_string(),
        ),
        MoleTask::Purge => (
            "清理构建产物？",
            "Mole 会重新扫描并移除届时符合条件的旧构建产物，这些产物会被永久删除。".into(),
        ),
        MoleTask::Optimize => (
            "运行系统优化？",
            "Mole 会执行当前权限允许的系统维护。需管理员权限的步骤可能被跳过。".into(),
        ),
    };
    if !confirm(window, title, &description, "执行")? {
        return Ok(json!({ "cancelled": true }));
    }
    check_tool_capability(window.app_handle(), MOLE_ID, ToolCapability::MoleManage)?;
    if valid.created.elapsed() >= PREVIEW_TTL
        || mole_version(&valid.executable).as_deref() != Some(&valid.version)
    {
        return Err(expired.into());
    }
    let plan = plan.take().expect("validated maintenance plan");
    let executable = &plan.executable;
    let output = match plan.task {
        MoleTask::Uninstall => {
            let target = plan.target.expect("uninstall target");
            let result = if let Some(review) = &plan.uninstall_review {
                let script = mole_uninstall::supported_script(executable).ok_or(expired)?;
                if Identity::read(&target.path, true)? != target.identity {
                    return Err("应用自预览后发生变化，请重新检查此应用。".into());
                }
                mole_uninstall::apply(&script, &target.path, review)?
            } else {
                let latest = uninstall_target(executable, &target.path)?;
                if target.identity != latest.identity || target.app_name != latest.app_name {
                    return Err("应用自预览后发生变化，请重新检查此应用。".into());
                }
                uninstall(executable, latest.app_name.as_deref().unwrap(), false)?
            };
            if result.success() && target.path.exists() {
                return Err(format!(
                    "应用仍在原位置，请查看 Mole 输出。\n{}",
                    result.log()
                ));
            }
            result
        }
        MoleTask::Installer => {
            let target = plan.target.expect("installer target");
            if Identity::read(&target.path, false)? != target.identity {
                return Err("安装包自预览后发生变化，请重新扫描。".into());
            }
            let command = installer_command(executable,
                "MOLE_TEST_MODE=1; source \"$1\"; unset MOLE_TEST_MODE; export MOLE_DELETE_MODE=trash; mole_delete \"$2\" false",
                Some(&target.path))?;
            let result = capture_until(command, LOG_LIMIT, None)?;
            if result.success() && target.path.exists() {
                return Err("Mole 没有将安装包移到废纸篓。".into());
            }
            result
        }
        MoleTask::Purge => capture_until(
            mole_process(executable, &["purge", "--yes"]),
            LOG_LIMIT,
            None,
        )?,
        MoleTask::Optimize => {
            capture_until(mole_process(executable, &["optimize"]), LOG_LIMIT, None)?
        }
    };
    Ok(output.result())
}
