use super::{
    capture_controlled, capture_read, capture_streamed, capture_until, check_tool_capability,
    configure, confirm, ensure_active, friendly, mole_installation, mole_path, mole_process,
    mole_uninstall, mole_version, watch_scan_paths, Captured, Channel, MoleTask, ProcessDeadline,
    ToolCapability, INVENTORY_LIMIT, LOG_LIMIT, MOLE_ID, MOLE_SCAN_TIMEOUT, PREVIEW_TTL,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    env, fs,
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

impl Plan {
    fn matches(&self, token: &str, task: Option<MoleTask>) -> bool {
        self.token == token
            && self.created.elapsed() < PREVIEW_TTL
            && task.is_none_or(|task| task == self.task)
    }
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
    size: String,
    source: String,
}

#[derive(Deserialize)]
struct UninstallCandidate {
    name: String,
    path: PathBuf,
}

fn read_apps<T: serde::de::DeserializeOwned>(
    command: Command,
    cancelled: &dyn Fn() -> bool,
) -> Result<Vec<T>, String> {
    let output = capture_read(
        command,
        INVENTORY_LIMIT,
        MOLE_SCAN_TIMEOUT,
        cancelled,
        "读取应用列表超时。",
    )?
    .require_success("读取应用列表")?;
    serde_json::from_str(&output.stdout).map_err(|_| "当前 Mole 未返回可用的应用列表。".into())
}

pub(super) fn find_mole_script(
    executable: &Path,
    name: &str,
    can_source: impl Fn(&str) -> bool,
) -> Result<Option<PathBuf>, String> {
    let real = executable.canonicalize().map_err(friendly)?;
    let root = real
        .parent()
        .and_then(Path::parent)
        .ok_or("Mole 路径无效。")?;
    Ok([
        root.join("libexec/bin").join(name),
        root.join("bin").join(name),
    ]
    .into_iter()
    .find(|path| fs::read_to_string(path).is_ok_and(|body| can_source(&body))))
}

fn target_inventory_command(executable: &Path) -> Command {
    let script = find_mole_script(executable, "uninstall.sh", |body| {
        body.contains("uninstall_list_apps()")
            && body
                .lines()
                .any(|line| line.trim() == r#"[[ "${BASH_SOURCE[0]}" != "$0" ]] || main "$@""#)
    });
    // Target validation uses only names and paths. Mole resolves the selected app's
    // Homebrew source later, during its targeted preview and execution.
    let mut command = match script.ok().flatten() {
        Some(script) => source_command(
            r#"source "$1" && { get_brew_cask_name() { return 1; }; uninstall_list_apps; }"#,
            &script,
        ),
        None => mole_process(executable, &["uninstall", "--list"]),
    };
    command.env("MO_NO_OPLOG", "1");
    command
}

fn installer_command(
    executable: &Path,
    script: &str,
    target: Option<&Path>,
) -> Result<Command, String> {
    let path = find_mole_script(executable, "installer.sh", |body| {
        body.contains("scan_all_installers()")
            && body.contains(r#"if [[ "${MOLE_TEST_MODE:-0}" != "1" ]]; then"#)
    })?
    .ok_or("当前 Mole 安装不支持图形化安装包扫描。")?;
    let mut command = source_command(script, &path);
    if let Some(target) = target {
        command.arg(target);
    }
    Ok(command)
}

pub(super) fn source_command(script: &str, path: &Path) -> Command {
    let mut command = Command::new("/bin/bash");
    configure(&mut command);
    command.env("PATH", mole_path()).env_remove("MOLE_DRY_RUN");
    command.args(["-c", script, "keyline-mole"]).arg(path);
    command
}

fn is_installer(path: &Path) -> bool {
    path.is_absolute()
        && matches!(
            path.extension().and_then(|value| value.to_str()),
            Some("dmg" | "pkg" | "mpkg" | "iso" | "xip" | "zip")
        )
}

fn installers(
    executable: &Path,
    cancelled: &dyn Fn() -> bool,
    updates: Option<&Channel<String>>,
) -> Result<Vec<(PathBuf, Identity)>, String> {
    // Newer Mole publishes NUL-delimited results only after a root finishes.
    // Report roots and published candidates without changing its scan budget.
    let command = installer_command(
        executable,
        r#"
        MOLE_TEST_MODE=1
        source "$1"
        if ! declare -p INSTALLER_SCAN_PATHS >/dev/null 2>&1 ||
            ! grep -Fq 'Publish NUL-delimited candidates' "$1"; then
            scan_all_installers
            exit $?
        fi
        set -o pipefail
        deadline=$((SECONDS + 10#${MOLE_TIMEOUT_DISK_VERIFY_SEC%%.*}))
        for dir in "${INSTALLER_SCAN_PATHS[@]}"; do
            [[ -d "$dir" ]] || continue
            printf '正在扫描: %s\n' "$(mole_terminal_safe_text "$dir")" >&2
            scan_installers_in_path "$dir" "$deadline" | while IFS= read -r -d '' file; do
                printf '找到安装包: %s\n' "$(mole_terminal_safe_text "$file")" >&2
                printf '%s\0' "$file"
            done || exit $?
        done
    "#,
        None,
    )?;
    let output = capture_streamed(
        command,
        INVENTORY_LIMIT,
        Stdio::null(),
        Some(ProcessDeadline {
            timeout: MOLE_SCAN_TIMEOUT,
            cancelled,
            message: "扫描安装包超时。",
        }),
        None,
        updates,
    )?
    .require_success("扫描安装包")?;
    if output.truncated {
        return Err("安装包清单超出读取上限。".into());
    }
    let mut paths: Vec<_> = if output.stdout.contains('\0') {
        output
            .stdout
            .split('\0')
            .map(PathBuf::from)
            .filter(|path| is_installer(path))
            .collect()
    } else {
        output
            .stdout
            .lines()
            .map(PathBuf::from)
            .filter(|path| is_installer(path))
            .collect()
    };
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

fn application_rows(entries: &[AppEntry], include_icons: bool) -> Value {
    Value::Array(
        entries
            .iter()
            .filter(|app| !app.target.starts_with("/System"))
            .map(|app| {
                let mut row = json!({ "name": app.name, "path": app.target });
                if include_icons {
                    row["iconDataUrl"] = json!(app.icon);
                }
                row
            })
            .collect(),
    )
}

fn installer_row(path: &Path, bytes: u64) -> Value {
    json!({ "name": path.file_name().map(|name| name.to_string_lossy()), "path": path, "bytes": bytes })
}

pub(super) fn inventory(
    app: &AppHandle,
    task: MoleTask,
    include_icons: bool,
    refresh: Option<bool>,
    cancelled: &dyn Fn() -> bool,
    updates: Option<&Channel<String>>,
) -> Result<Value, String> {
    if let (MoleTask::Uninstall, Some(refresh)) = (task, refresh) {
        ensure_active(cancelled)?;
        let rows = if refresh {
            let mut entries = platform::list_apps()?;
            entries.sort_by_cached_key(|entry| entry.name.to_lowercase());
            application_rows(&entries, include_icons)
        } else {
            crate::launcher::read_application_catalog(app, |entries| {
                application_rows(entries, include_icons)
            })?
        };
        ensure_active(cancelled)?;
        return Ok(rows);
    }
    let (executable, _) = mole_installation().ok_or("请先安装 Mole。")?;
    let rows: Vec<_> = match task {
        MoleTask::Uninstall => {
            let command = mole_process(&executable, &["uninstall", "--list"]);
            read_apps::<App>(command, cancelled)?
                .into_iter()
                .map(|app| {
                    let mut row = json!({
                        "name": app.name,
                        "path": app.path,
                        "size": app.size,
                        "source": app.source,
                    });
                    if include_icons {
                        row["iconDataUrl"] = json!(crate::platform::application_icon(&app.path));
                    }
                    row
                })
                .collect()
        }
        MoleTask::Installer => installers(&executable, cancelled, updates)?
            .into_iter()
            .map(|(path, identity)| installer_row(&path, identity.2))
            .collect(),
        _ => return Err("此工具没有可选项目列表。".into()),
    };
    Ok(json!(rows))
}

fn uninstall_target(
    executable: &Path,
    path: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Result<Target, String> {
    let inventory =
        read_apps::<UninstallCandidate>(target_inventory_command(executable), cancelled)?;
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

fn uninstall(
    executable: &Path,
    name: &str,
    preview: bool,
    cancelled: &dyn Fn() -> bool,
) -> Result<Captured, String> {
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
    ensure_active(cancelled)?;
    capture_controlled(
        command,
        LOG_LIMIT,
        Stdio::from(confirmation),
        preview.then_some(ProcessDeadline {
            timeout: MOLE_SCAN_TIMEOUT,
            cancelled,
            message: "预览卸载超时。",
        }),
    )
}

pub(super) fn preview(
    task: MoleTask,
    target: Option<&str>,
    cancelled: &dyn Fn() -> bool,
    updates: Option<&Channel<String>>,
) -> Result<Value, String> {
    *PLAN.lock().map_err(friendly)? = None;
    let (mut executable, mut version) = mole_installation().ok_or("请先安装 Mole。")?;
    if task == MoleTask::Uninstall {
        if let Some(reviewed) = mole_uninstall::reviewed_executable(&executable) {
            if reviewed != executable {
                let reviewed_version =
                    mole_version(&reviewed).ok_or("兼容的 Mole 卸载程序已变化，请重新预览。")?;
                executable = reviewed;
                version = reviewed_version;
            }
        }
    }
    let mut uninstall_review = None;
    let (selected, output) = match (task, target.map(Path::new)) {
        (MoleTask::Uninstall, Some(path)) => {
            if let Some(script) = mole_uninstall::supported_script(&executable) {
                let identity = Identity::read(path, true)?;
                let (output, review) = mole_uninstall::preview(&script, path, cancelled)?;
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
                let target = uninstall_target(&executable, path, cancelled)?;
                let output = uninstall(
                    &executable,
                    target.app_name.as_deref().unwrap(),
                    true,
                    cancelled,
                )?
                .require_success("读取卸载清单")?
                .log();
                (Some(target), output)
            }
        }
        (MoleTask::Installer, Some(path)) => {
            let (_, identity) = installers(&executable, cancelled, updates)?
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
            let scan = || {
                capture_streamed(
                    mole_process(&executable, &[operation, "--dry-run"]),
                    LOG_LIMIT,
                    Stdio::null(),
                    Some(ProcessDeadline {
                        timeout: MOLE_SCAN_TIMEOUT,
                        cancelled,
                        message: "Mole 扫描超时。",
                    }),
                    updates,
                    None,
                )
            };
            let report = if let (MoleTask::Purge, Some(updates)) = (task, updates) {
                let path = env::var_os("XDG_CACHE_HOME")
                    .filter(|value| !value.is_empty())
                    .map(PathBuf::from)
                    .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".cache")))
                    .map(|cache| cache.join("mole/purge_scanning"));
                watch_scan_paths(path, Some(updates), false, scan)?
            } else {
                scan()?
            };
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
    if task == MoleTask::Installer {
        if let Some(target) = &selected {
            response["installer"] = installer_row(&target.path, target.identity.2);
        }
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

pub(super) fn apply(
    window: &WebviewWindow,
    token: &str,
    task: Option<MoleTask>,
    cancelled: &dyn Fn() -> bool,
) -> Result<Value, String> {
    let mut plan = PLAN.lock().map_err(friendly)?;
    let expired = "预览已失效，请重新预览。";
    let valid = plan
        .as_ref()
        .filter(|plan| plan.matches(token, task))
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
    ensure_active(cancelled)?;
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
                mole_uninstall::apply(&script, &target.path, review, cancelled)?
            } else {
                let latest = uninstall_target(executable, &target.path, cancelled)?;
                if target.identity != latest.identity || target.app_name != latest.app_name {
                    return Err("应用自预览后发生变化，请重新预览。".into());
                }
                uninstall(
                    executable,
                    latest.app_name.as_deref().unwrap(),
                    false,
                    cancelled,
                )?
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installer_names_are_strings_in_the_extension_response() {
        let row = installer_row(Path::new("/tmp/示例安装包.dmg"), 1024);
        assert_eq!(row["name"], "示例安装包.dmg");
        assert_eq!(row["path"], "/tmp/示例安装包.dmg");
        assert_eq!(row["bytes"], 1024);
    }

    #[test]
    fn uninstall_target_uses_guarded_helper_or_cli_without_inventory_metadata() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let bin = root.join("bin");
        let app = root.join("Example.app");
        fs::create_dir(&bin).unwrap();
        fs::create_dir(&app).unwrap();
        let executable = bin.join("mo");
        fs::write(
            &executable,
            r#"#!/bin/sh
[ "$1" = "uninstall" ] && [ "$2" = "--list" ] && cat "$(dirname "$0")/cli.json"
"#,
        )
        .unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).unwrap();
        for (file, name) in [("fast.json", "Example"), ("cli.json", "example-cli")] {
            fs::write(
                bin.join(file),
                json!([{"name":name,"path":app}]).to_string(),
            )
            .unwrap();
        }
        let script = bin.join("uninstall.sh");
        fs::write(&script, r#"get_brew_cask_name() { return 0; }
uninstall_list_apps() {
    [[ "$MO_NO_OPLOG" == 1 ]] && ! get_brew_cask_name && cat "$(dirname "${BASH_SOURCE[0]}")/fast.json"
}
[[ "${BASH_SOURCE[0]}" != "$0" ]] || main "$@"
"#).unwrap();
        let target = || {
            uninstall_target(&executable, &app, &|| false)
                .unwrap()
                .app_name
                .unwrap()
        };
        assert_eq!(target(), "Example");
        assert!(uninstall_target(&executable, &app, &|| true).is_err());

        fs::write(&script, "uninstall_list_apps() { exit 1; }").unwrap();
        assert_eq!(target(), "example-cli");
        fs::write(
            bin.join("cli.json"),
            json!([
                {"name":"Example","path":app}, {"name":"Example","path":"/Applications/Other.app"}
            ])
            .to_string(),
        )
        .unwrap();
        assert!(uninstall_target(&executable, &app, &|| false).is_err());
    }

    #[test]
    fn uninstall_apply_accepts_only_a_fresh_uninstall_plan() {
        let mut plan = Plan {
            token: "token".into(),
            task: MoleTask::Purge,
            target: None,
            uninstall_review: None,
            executable: PathBuf::from("fixture"),
            version: "1.0".into(),
            created: Instant::now(),
        };
        assert!(plan.matches("token", None));
        assert!(!plan.matches("token", Some(MoleTask::Uninstall)));
        plan.task = MoleTask::Uninstall;
        assert!(plan.matches("token", Some(MoleTask::Uninstall)));
        assert!(!plan.matches("other-token", Some(MoleTask::Uninstall)));
        plan.created -= PREVIEW_TTL;
        assert!(!plan.matches("token", Some(MoleTask::Uninstall)));
    }
}
