use std::{
    fs,
    path::{Path, PathBuf},
};
#[cfg(target_os = "macos")]
use std::{
    process::{Command, Stdio},
    thread,
    time::Duration,
};

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
#[cfg(unix)]
use std::os::unix::process::CommandExt;

#[cfg(target_os = "macos")]
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(target_os = "macos")]
use serde_json::json;
use sha2::{Digest, Sha256};
use tauri::{path::BaseDirectory, AppHandle, Manager};
use uuid::Uuid;

#[cfg(target_os = "macos")]
const STAGED_UPDATE_FILENAME: &str = "staged-update.json";
const MAX_RETAINED_RUNTIME_VERSIONS: usize = 2;

#[cfg(target_os = "macos")]
const MACOS_SWAP_SCRIPT: &str = r#"
OLD_PID="$1"
STAGED="$2"
TARGET="$3"
BACKUP="$4"
MANIFEST="$5"
LOG_PATH="$6"
NO_OPEN="$7"
UPDATE_ID="$8"
STAGED_INODE="$9"

i=0
while [ "$i" -lt 240 ] && kill -0 "$OLD_PID" 2>/dev/null; do
  sleep 0.05
  i=$((i + 1))
done
if kill -0 "$OLD_PID" 2>/dev/null; then
  exit 1
fi
if [ ! -d "$STAGED" ]; then
  exit 1
fi
# The app may have dismissed the update during shutdown. Never consume a
# different update that happens to use the same staging path.
if [ -n "$UPDATE_ID" ]; then
  [ "$(/usr/bin/plutil -extract updateId raw -o - "$MANIFEST" 2>/dev/null)" = "$UPDATE_ID" ] || exit 1
  [ "$(/usr/bin/stat -f %i "$STAGED" 2>/dev/null)" = "$STAGED_INODE" ] || exit 1
fi
rm -rf "$BACKUP" 2>/dev/null || true
if [ -d "$TARGET" ]; then
  if ! mv "$TARGET" "$BACKUP"; then
    exit 1
  fi
fi
if ! mv "$STAGED" "$TARGET"; then
  if [ -d "$BACKUP" ]; then
    mv "$BACKUP" "$TARGET" 2>/dev/null || true
  fi
  exit 1
fi
rm -rf "$BACKUP" "$MANIFEST" 2>/dev/null || true
if [ "$NO_OPEN" != "1" ]; then
  if [ -n "$LOG_PATH" ]; then
    /usr/bin/open -a "$TARGET" --stdout "$LOG_PATH" --stderr "$LOG_PATH" --args --show </dev/null >/dev/null 2>&1 || true
  else
    /usr/bin/open -a "$TARGET" --args --show </dev/null >/dev/null 2>&1 || true
  fi
fi
"#;

#[derive(Clone, Debug)]
pub(crate) struct StagedRuntimePaths {
    pub runtime_hash: String,
    pub node_path: PathBuf,
    pub runner_path: PathBuf,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg(target_os = "macos")]
pub(crate) struct StagedUpdateManifest {
    pub update_id: String,
    pub staged_bundle_path: String,
    pub target_bundle_path: String,
    pub bundle_id: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub revision: Option<String>,
    pub agent_runtime_hash: String,
    #[serde(default)]
    pub ui_only: bool,
    #[serde(default)]
    pub staged_at: u64,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub log_path: Option<String>,
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        builder.mode(0o700);
    }
    builder.create(dir).map_err(|e| {
        if crate::i18n::is_en() {
            format!("Could not create private directory {}: {e}", dir.display())
        } else {
            format!("无法创建私有目录 {}: {e}", dir.display())
        }
    })
}

/// Computes the identity of the bundled Agent runner and its pinned npm distribution.
/// Must stay byte-for-byte consistent with `computeRuntimeHashForBundle` in `scripts/dev-macos.mjs`.
pub(crate) fn compute_runtime_hash_from_dir(runtime_dir: &Path) -> Result<String, String> {
    let runner_path = runtime_dir.join("agent-runner.mjs");
    let runner_bytes = fs::read(&runner_path).map_err(|e| {
        if crate::i18n::is_en() {
            format!(
                "Could not read Agent runtime {}: {e}",
                runner_path.display()
            )
        } else {
            format!("无法读取 Agent 运行时 {}: {e}", runner_path.display())
        }
    })?;
    let bridge_path = runtime_dir.join("mcp-stdio-bridge.mjs");
    let bridge_bytes = fs::read(&bridge_path).unwrap_or_default();

    let mut hasher = Sha256::new();
    hasher.update(b"agent-runner.mjs\0");
    hasher.update(&runner_bytes);
    hasher.update(b"\0mcp-stdio-bridge.mjs\0");
    hasher.update(&bridge_bytes);
    if runtime_dir.join("npm").is_dir() {
        for name in ["npm/.keyline-node-release", "npm/package.json"] {
            let path = runtime_dir.join(name);
            let bytes = fs::read(&path)
                .map_err(|e| format!("无法读取内置 npm 版本文件 {}: {e}", path.display()))?;
            hasher.update(b"\0");
            hasher.update(name.as_bytes());
            hasher.update(b"\0");
            hasher.update(&bytes);
        }
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    ensure_private_dir(dst)?;
    let entries = fs::read_dir(src).map_err(|e| {
        if crate::i18n::is_en() {
            format!("Could not read directory {}: {e}", src.display())
        } else {
            format!("无法读取目录 {}: {e}", src.display())
        }
    })?;
    for entry in entries {
        let entry = entry.map_err(|e| {
            if crate::i18n::is_en() {
                format!("Failed to traverse directory: {e}")
            } else {
                format!("遍历目录失败: {e}")
            }
        })?;
        let file_type = entry.file_type().map_err(|e| {
            if crate::i18n::is_en() {
                format!("Failed to read file type: {e}")
            } else {
                format!("读取文件类型失败: {e}")
            }
        })?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if file_type.is_file() {
            fs::copy(&from, &to).map_err(|e| {
                if crate::i18n::is_en() {
                    format!("Failed to copy file {}: {e}", from.display())
                } else {
                    format!("复制文件 {} 失败: {e}", from.display())
                }
            })?;
        }
    }
    Ok(())
}

fn clone_or_copy_executable(src: &Path, dst: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        // On APFS, `/bin/cp -c` creates an instant copy-on-write clone using 0 extra bytes
        // while preserving Mach-O code signatures and decoupling `process.execPath` from `.app` swaps.
        let cloned = Command::new("/bin/cp")
            .arg("-c")
            .arg(src)
            .arg(dst)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if cloned {
            let _ = fs::set_permissions(dst, fs::Permissions::from_mode(0o755));
            return Ok(());
        }
    }
    fs::copy(src, dst).map_err(|e| {
        if crate::i18n::is_en() {
            format!("Could not copy runtime binary {}: {e}", src.display())
        } else {
            format!("无法复制运行时二进制 {}: {e}", src.display())
        }
    })?;
    #[cfg(unix)]
    fs::set_permissions(dst, fs::Permissions::from_mode(0o755)).map_err(|e| {
        if crate::i18n::is_en() {
            format!(
                "Could not set executable permissions on {}: {e}",
                dst.display()
            )
        } else {
            format!("无法设置可执行权限 {}: {e}", dst.display())
        }
    })?;
    Ok(())
}

fn prune_old_runtime_dirs(runtimes_root: &Path, active_hash: &str) {
    let Ok(entries) = fs::read_dir(runtimes_root) else {
        return;
    };
    let mut dirs: Vec<(PathBuf, std::time::SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name == active_hash {
            continue;
        }
        if name.starts_with(".staging-") {
            let _ = fs::remove_dir_all(&path);
            continue;
        }
        if !path.is_dir() {
            continue;
        }
        let mtime = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        dirs.push((path, mtime));
    }
    dirs.sort_by(|a, b| b.1.cmp(&a.1));
    let keep_other = MAX_RETAINED_RUNTIME_VERSIONS.saturating_sub(1);
    for (old_dir, _) in dirs.into_iter().skip(keep_other) {
        let _ = fs::remove_dir_all(old_dir);
    }
}

#[allow(dead_code)]
pub(crate) fn stage_runtime_into_dir(
    runtime_src_dir: &Path,
    node_src: &Path,
    data_dir: &Path,
) -> Result<StagedRuntimePaths, String> {
    stage_runtime_into_dir_with_npm_fallback(runtime_src_dir, None, node_src, data_dir)
}

pub(crate) fn stage_runtime_into_dir_with_npm_fallback(
    runtime_src_dir: &Path,
    npm_fallback_root: Option<&Path>,
    node_src: &Path,
    data_dir: &Path,
) -> Result<StagedRuntimePaths, String> {
    let runtime_hash = compute_runtime_hash_from_dir(runtime_src_dir)?;
    let node_meta = fs::metadata(node_src).map_err(|e| {
        if crate::i18n::is_en() {
            format!(
                "Could not read keyline-node metadata {}: {e}",
                node_src.display()
            )
        } else {
            format!("无法读取 keyline-node 元数据 {}: {e}", node_src.display())
        }
    })?;
    let expected_ready = format!("v1:{}:{}\n", runtime_hash, node_meta.len());

    let runtimes_root = data_dir.join("runtimes");
    ensure_private_dir(&runtimes_root)?;
    let target_dir = runtimes_root.join(&runtime_hash);
    let ready_marker = target_dir.join(".ready");
    let node_bin_name = format!("keyline-node{}", std::env::consts::EXE_SUFFIX);
    let target_node = target_dir.join(&node_bin_name);
    let target_runner = target_dir.join("agent-runner.mjs");
    let npm_src = if runtime_src_dir.join("npm").is_dir() {
        Some(runtime_src_dir.join("npm"))
    } else {
        npm_fallback_root
            .map(|r| r.join("npm"))
            .filter(|p| p.is_dir())
    };
    let has_npm = npm_src.is_some();

    if ready_marker.is_file()
        && target_node.is_file()
        && target_runner.is_file()
        && (!has_npm || target_dir.join("npm/bin/npm-cli.js").is_file())
        && fs::read_to_string(&ready_marker).ok().as_deref() == Some(expected_ready.as_str())
    {
        return Ok(StagedRuntimePaths {
            runtime_hash,
            node_path: target_node,
            runner_path: target_runner,
        });
    }

    let staging_dir = runtimes_root.join(format!(".staging-{}", Uuid::new_v4().simple()));
    ensure_private_dir(&staging_dir)?;

    let stage_result = (|| -> Result<(), String> {
        fs::copy(
            runtime_src_dir.join("agent-runner.mjs"),
            staging_dir.join("agent-runner.mjs"),
        )
        .map_err(|e| {
            if crate::i18n::is_en() {
                format!("Failed to stage agent-runner.mjs: {e}")
            } else {
                format!("暂存 agent-runner.mjs 失败: {e}")
            }
        })?;

        let bridge_src = runtime_src_dir.join("mcp-stdio-bridge.mjs");
        if bridge_src.is_file() {
            fs::copy(&bridge_src, staging_dir.join("mcp-stdio-bridge.mjs")).map_err(|e| {
                if crate::i18n::is_en() {
                    format!("Failed to stage mcp-stdio-bridge.mjs: {e}")
                } else {
                    format!("暂存 mcp-stdio-bridge.mjs 失败: {e}")
                }
            })?;
        }

        let broker_src = runtime_src_dir.join("runtime-broker.mjs");
        if broker_src.is_file() {
            fs::copy(&broker_src, staging_dir.join("runtime-broker.mjs")).map_err(|e| {
                if crate::i18n::is_en() {
                    format!("Failed to stage runtime-broker.mjs: {e}")
                } else {
                    format!("暂存 runtime-broker.mjs 失败: {e}")
                }
            })?;
        }

        let skills_src = runtime_src_dir.join("builtin-skills");
        if skills_src.is_dir() {
            copy_dir_recursive(&skills_src, &staging_dir.join("builtin-skills"))?;
        } else if let Some(fallback_skills) = npm_fallback_root
            .map(|r| r.join("builtin-skills"))
            .filter(|p| p.is_dir())
        {
            copy_dir_recursive(&fallback_skills, &staging_dir.join("builtin-skills"))?;
        }
        if let Some(ref npm_dir) = npm_src {
            copy_dir_recursive(npm_dir, &staging_dir.join("npm"))?;
        }

        clone_or_copy_executable(node_src, &staging_dir.join(&node_bin_name))?;
        fs::write(staging_dir.join(".ready"), &expected_ready).map_err(|e| {
            if crate::i18n::is_en() {
                format!("Failed to write runtime ready marker: {e}")
            } else {
                format!("写入运行时就绪标记失败: {e}")
            }
        })?;
        Ok(())
    })();

    if let Err(err) = stage_result {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(err);
    }

    if target_dir.exists() {
        let _ = fs::remove_dir_all(&target_dir);
    }
    if let Err(rename_err) = fs::rename(&staging_dir, &target_dir) {
        let _ = fs::remove_dir_all(&staging_dir);
        if !(ready_marker.is_file()
            && target_node.is_file()
            && target_runner.is_file()
            && (!has_npm || target_dir.join("npm/bin/npm-cli.js").is_file()))
        {
            return Err(if crate::i18n::is_en() {
                format!("Failed to activate staged runtime directory: {rename_err}")
            } else {
                format!("激活暂存运行时目录失败: {rename_err}")
            });
        }
    }

    prune_old_runtime_dirs(&runtimes_root, &runtime_hash);

    Ok(StagedRuntimePaths {
        runtime_hash,
        node_path: target_node,
        runner_path: target_runner,
    })
}

pub(crate) fn stage_content_addressed_runtime(app: &AppHandle) -> Result<StagedRuntimePaths, String> {
    let embedded_runner = app
        .path()
        .resolve("raycast-runtime/agent-runner.mjs", BaseDirectory::Resource)
        .map_err(|_| {
            crate::i18n::tr(
                "无法解析内置 Agent 运行时路径。",
                "Could not resolve the bundled Agent runtime path.",
            )
            .to_owned()
        })?;
    let embedded_runtime_dir = embedded_runner.parent().ok_or_else(|| {
        crate::i18n::tr("无效的 Agent 运行时目录。", "Invalid Agent runtime directory.").to_owned()
    })?;
    let ota_runtime_dir = app
        .try_state::<crate::ota::HotUiAssetState>()
        .and_then(|ota| ota.resolve_active_runtime_dir());
    let (runtime_src_dir, npm_fallback): (&Path, Option<&Path>) = match ota_runtime_dir.as_deref() {
        Some(ota_dir) => (ota_dir, Some(embedded_runtime_dir)),
        None => (embedded_runtime_dir, None),
    };
    let node_src = std::env::current_exe()
        .map_err(|_| {
            crate::i18n::tr("无法定位当前可执行文件。", "Could not locate the current executable.")
                .to_owned()
        })?
        .with_file_name(format!("keyline-node{}", std::env::consts::EXE_SUFFIX));

    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|_| {
            crate::i18n::tr(
                "无法定位应用数据目录。",
                "Could not locate the application data directory.",
            )
            .to_owned()
        })?
        .join("agent");
    ensure_private_dir(&data_dir)?;
    let data_dir = data_dir.canonicalize().unwrap_or(data_dir);
    #[cfg(windows)]
    let data_dir = dunce::simplified(&data_dir).to_path_buf();
    #[allow(unused_mut)]
    let mut staged = stage_runtime_into_dir_with_npm_fallback(
        runtime_src_dir,
        npm_fallback,
        &node_src,
        &data_dir,
    )?;
    #[cfg(windows)]
    {
        staged.node_path = dunce::simplified(&staged.node_path).to_path_buf();
        staged.runner_path = dunce::simplified(&staged.runner_path).to_path_buf();
    }
    Ok(staged)
}

#[cfg(target_os = "macos")]
fn verify_macos_staged_bundle(
    staged: &Path,
    target: &Path,
    expected_bundle_id: &str,
) -> Result<(), String> {
    if !staged.is_dir() {
        return Err(crate::i18n::tr(
            "暂存的应用包不存在或已被移除。",
            "Staged application bundle does not exist or has been removed.",
        )
        .into());
    }
    if staged.extension().and_then(|e| e.to_str()) != Some("app")
        || target.extension().and_then(|e| e.to_str()) != Some("app")
    {
        return Err(crate::i18n::tr(
            "更新包路径不是有效的 .app 应用包。",
            "Update path is not a valid .app bundle.",
        )
        .into());
    }
    let staged_parent = staged.parent().ok_or(crate::i18n::tr(
        "无效的暂存包父目录。",
        "Invalid staged bundle parent directory.",
    ))?;
    let target_parent = target.parent().ok_or(crate::i18n::tr(
        "无效的目标包父目录。",
        "Invalid target bundle parent directory.",
    ))?;
    let staged_parent_canon = staged_parent.canonicalize().map_err(|_| {
        crate::i18n::tr("无法解析暂存包目录。", "Could not resolve staged bundle directory.")
            .to_owned()
    })?;
    let target_parent_canon = target_parent.canonicalize().map_err(|_| {
        crate::i18n::tr(
            "无法解析目标安装目录。",
            "Could not resolve target installation directory.",
        )
        .to_owned()
    })?;
    if staged_parent_canon != target_parent_canon {
        return Err(crate::i18n::tr(
            "安全校验失败：暂存包必须与目标应用位于同一目录。",
            "Security check failed: staged bundle must be in the same directory as the target app.",
        )
        .into());
    }

    let info_plist = staged.join("Contents").join("Info.plist");
    let plist_out = Command::new("/usr/libexec/PlistBuddy")
        .arg("-c")
        .arg("Print CFBundleIdentifier")
        .arg(&info_plist)
        .output()
        .map_err(|e| {
            if crate::i18n::is_en() {
                format!("Could not read staged bundle identifier: {e}")
            } else {
                format!("无法读取暂存包标识: {e}")
            }
        })?;
    if !plist_out.status.success() {
        return Err(crate::i18n::tr(
            "无法校验暂存包的 CFBundleIdentifier。",
            "Could not verify the staged bundle's CFBundleIdentifier.",
        )
        .into());
    }
    let actual_bundle_id = String::from_utf8_lossy(&plist_out.stdout).trim().to_owned();
    if actual_bundle_id != expected_bundle_id {
        return Err(if crate::i18n::is_en() {
            format!(
                "Security check failed: staged bundle identifier ({actual_bundle_id}) does not match the current app ({expected_bundle_id})."
            )
        } else {
            format!(
                "安全校验失败：暂存包标识（{actual_bundle_id}）与当前应用（{expected_bundle_id}）不一致。"
            )
        });
    }

    let sign_ok = Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(staged)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    if !sign_ok {
        return Err(crate::i18n::tr(
            "安全校验失败：暂存应用包未通过 macOS 代码签名严格校验。",
            "Security check failed: staged app bundle failed strict macOS code signature verification.",
        )
        .into());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
struct DevSwapGuard {
    lock: fs::File,
    update_id: String,
    staged_inode: u64,
}

#[cfg(target_os = "macos")]
fn claim_dev_swap(
    manifest: &StagedUpdateManifest,
    manifest_path: &Path,
    parent: &Path,
) -> Result<DevSwapGuard, String> {
    use std::os::unix::fs::MetadataExt;

    // macOS File::try_lock and lockf(1) use the same BSD flock. Never wait
    // for dev:mac here: its owner may be waiting for this host to exit.
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(parent.join(".keyline-dev-build.lock"))
        .map_err(|e| e.to_string())?;
    lock.try_lock().map_err(|_| {
        crate::i18n::tr(
            "开发包正在更新，请稍后再试。",
            "A development build is already updating. Try again later.",
        )
        .to_owned()
    })?;
    let stale = || {
        crate::i18n::tr(
            "暂存更新已变化，请刷新后重试。",
            "The staged update changed. Refresh and try again.",
        )
        .to_owned()
    };
    let current: StagedUpdateManifest = match fs::read(manifest_path)
        .ok()
        .and_then(|data| serde_json::from_slice(&data).ok())
    {
        Some(v) => v,
        None => {
            let _ = lock.unlock();
            return Err(stale());
        }
    };
    if manifest.update_id.is_empty()
        || current.update_id != manifest.update_id
        || current.target_bundle_path != manifest.target_bundle_path
        || current.staged_bundle_path != manifest.staged_bundle_path
        || current.bundle_id != manifest.bundle_id
    {
        let _ = lock.unlock();
        return Err(stale());
    }
    let staged_inode = match fs::metadata(&current.staged_bundle_path) {
        Ok(meta) => meta.ino(),
        Err(_) => {
            let _ = lock.unlock();
            return Err(stale());
        }
    };
    Ok(DevSwapGuard {
        lock,
        update_id: current.update_id,
        staged_inode,
    })
}

#[cfg(target_os = "macos")]
fn spawn_macos_swap_helper(
    old_pid: u32,
    staged: &Path,
    target: &Path,
    backup: &Path,
    manifest: &Path,
    log_path: Option<&str>,
    no_open: bool,
    guard: Option<DevSwapGuard>,
) -> Result<(), String> {
    let mut cmd = Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(MACOS_SWAP_SCRIPT)
        .arg("keyline-swap-helper")
        .arg(old_pid.to_string())
        .arg(staged)
        .arg(target)
        .arg(backup)
        .arg(manifest)
        .arg(log_path.unwrap_or(""))
        .arg(if no_open { "1" } else { "0" });
    if let Some(guard) = guard {
        // The helper does not read stdin. Hand off the locked open file
        // description without a gap, including while the old process exits.
        cmd.arg(guard.update_id)
            .arg(guard.staged_inode.to_string())
            .stdin(Stdio::from(guard.lock));
    } else {
        cmd.stdin(Stdio::null());
    }
    cmd.stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);
    cmd.spawn().map(|_| ()).map_err(|e| {
        if crate::i18n::is_en() {
            format!("Could not start the app bundle swap helper: {e}")
        } else {
            format!("无法启动应用包替换助手: {e}")
        }
    })
}

pub(crate) fn apply_staged_update(app: &AppHandle, args: Value) -> Result<Value, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, args);
        return Err(crate::i18n::tr(
            "当前平台暂不支持自动应用暂存更新，请手动重启更新。",
            "Automatic staged updates are not yet supported on this platform. Please restart and update manually.",
        )
        .into());
    }

    #[cfg(target_os = "macos")]
    {
        let data_dir = app
            .path()
            .app_data_dir()
            .map_err(|_| {
                crate::i18n::tr(
                    "无法定位应用数据目录。",
                    "Could not locate the application data directory.",
                )
                .to_owned()
            })?
            .join("agent");
        let manifest_path = data_dir.join(STAGED_UPDATE_FILENAME);
        let manifest: StagedUpdateManifest = if let Some(raw) = args.get("stagedUpdate") {
            serde_json::from_value(raw.clone()).map_err(|e| {
                if crate::i18n::is_en() {
                    format!("Invalid staged update manifest format: {e}")
                } else {
                    format!("暂存更新清单格式无效: {e}")
                }
            })?
        } else {
            let raw = fs::read_to_string(&manifest_path).map_err(|_| {
                crate::i18n::tr("未找到暂存更新清单。", "Staged update manifest not found.")
                    .to_owned()
            })?;
            serde_json::from_str(&raw).map_err(|e| {
                if crate::i18n::is_en() {
                    format!("Staged update manifest is corrupted: {e}")
                } else {
                    format!("暂存更新清单损坏: {e}")
                }
            })?
        };

        let expected_bundle_id = app.config().identifier.as_str();
        if manifest.bundle_id != expected_bundle_id {
            return Err(crate::i18n::tr(
                "暂存更新清单的包标识与当前应用不匹配。",
                "Staged update manifest bundle identifier does not match the current app.",
            )
            .into());
        }

        let staged_path = PathBuf::from(&manifest.staged_bundle_path);
        let target_path = PathBuf::from(&manifest.target_bundle_path);
        let parent = target_path.parent().ok_or(crate::i18n::tr(
            "无效的目标安装目录。",
            "Invalid target installation directory.",
        ))?;
        let guard = if expected_bundle_id == "dev.keyline.launcher.dev" {
            Some(claim_dev_swap(&manifest, &manifest_path, parent)?)
        } else {
            None
        };
        verify_macos_staged_bundle(&staged_path, &target_path, expected_bundle_id)?;

        let preserve_daemon = args
            .get("preserveDaemon")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let preserve_async_commands = args
            .get("preserveAsyncCommands")
            .and_then(Value::as_bool)
            .unwrap_or(!preserve_daemon);

        let backup_path = parent.join(format!(".Keyline.previous-{}.app", Uuid::new_v4().simple()));

        spawn_macos_swap_helper(
            std::process::id(),
            &staged_path,
            &target_path,
            &backup_path,
            &manifest_path,
            manifest.log_path.as_deref(),
            false,
            guard,
        )?;
        app.state::<crate::agent::AgentState>()
            .set_exit_behavior(preserve_daemon, preserve_async_commands);

        let app_clone = app.clone();
        thread::Builder::new()
            .name("keyline-update-exit".into())
            .spawn(move || {
                thread::sleep(Duration::from_millis(80));
                app_clone.exit(0);
            })
            .map_err(|e| {
                if crate::i18n::is_en() {
                    format!("Could not schedule graceful app exit: {e}")
                } else {
                    format!("无法调度应用平滑退出: {e}")
                }
            })?;

        Ok(json!({
            "ok": true,
            "preserveDaemon": preserve_daemon,
            "targetBundlePath": manifest.target_bundle_path,
            "updateId": manifest.update_id,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn runtime_hash_is_deterministic_and_sensitive_to_changes() {
        let dir = tempdir().expect("temp dir");
        fs::write(dir.path().join("agent-runner.mjs"), b"console.log('v1');").unwrap();
        fs::write(dir.path().join("mcp-stdio-bridge.mjs"), b"console.log('mcp1');").unwrap();

        let h1 = compute_runtime_hash_from_dir(dir.path()).expect("hash 1");
        let h2 = compute_runtime_hash_from_dir(dir.path()).expect("hash 2");
        assert_eq!(h1, h2);
        assert_eq!(h1.len(), 64);

        fs::write(dir.path().join("agent-runner.mjs"), b"console.log('v2');").unwrap();
        let h3 = compute_runtime_hash_from_dir(dir.path()).expect("hash 3");
        assert_ne!(h1, h3);

        fs::write(dir.path().join("agent-runner.mjs"), b"console.log('v1');").unwrap();
        fs::write(dir.path().join("mcp-stdio-bridge.mjs"), b"console.log('mcp2');").unwrap();
        let h4 = compute_runtime_hash_from_dir(dir.path()).expect("hash 4");
        assert_ne!(h1, h4);

        fs::create_dir(dir.path().join("npm")).unwrap();
        fs::write(dir.path().join("npm/package.json"), b"{}").unwrap();
        let version = dir.path().join("npm/.keyline-node-release");
        fs::write(&version, b"node-v1").unwrap();
        let h5 = compute_runtime_hash_from_dir(dir.path()).expect("hash with npm");
        fs::write(version, b"node-v2").unwrap();
        let h6 = compute_runtime_hash_from_dir(dir.path()).expect("hash with new npm");
        assert_ne!(h4, h5);
        assert_ne!(h5, h6);
    }

    #[cfg(unix)]
    #[test]
    fn stages_content_addressed_runtime_and_prunes_stale_versions() {
        let root = tempdir().expect("temp dir");
        let src = root.path().join("src-runtime");
        let data = root.path().join("data");
        let fake_node = root.path().join("keyline-node");
        fs::create_dir_all(src.join("builtin-skills/sample")).unwrap();
        let guide = "builtin-skills/sample/references/example.md";
        fs::create_dir_all(src.join(guide).parent().unwrap()).unwrap();
        fs::write(src.join(guide), b"# example").unwrap();
        fs::write(src.join("agent-runner.mjs"), b"export const v = 1;").unwrap();
        fs::write(src.join("mcp-stdio-bridge.mjs"), b"export const m = 1;").unwrap();
        fs::write(src.join("builtin-skills/sample/SKILL.md"), b"# skill").unwrap();
        fs::create_dir_all(src.join("npm/bin")).unwrap();
        fs::write(src.join("npm/package.json"), b"{}").unwrap();
        fs::write(src.join("npm/.keyline-node-release"), b"node-v1").unwrap();
        fs::write(src.join("npm/bin/npm-cli.js"), b"console.log('npm');").unwrap();
        fs::write(&fake_node, b"#!/bin/sh\necho ok\n").unwrap();
        fs::set_permissions(&fake_node, fs::Permissions::from_mode(0o755)).unwrap();

        let first = stage_runtime_into_dir(&src, &fake_node, &data).expect("stage 1");
        assert!(first.node_path.is_file());
        assert!(first.runner_path.is_file());
        assert!(first.runner_path.parent().unwrap().join("builtin-skills/sample/SKILL.md").is_file());

        assert_eq!(
            fs::read(first.runner_path.parent().unwrap().join(guide)).unwrap(),
            b"# example"
        );
        assert_eq!(
            fs::read(first.runner_path.parent().unwrap().join("npm/bin/npm-cli.js")).unwrap(),
            b"console.log('npm');"
        );

        // Staging identical runtime reuses existing directory.
        let cached = stage_runtime_into_dir(&src, &fake_node, &data).expect("stage cached");
        assert_eq!(cached.runtime_hash, first.runtime_hash);
        assert_eq!(cached.runner_path, first.runner_path);

        // Stage two newer versions and ensure oldest gets pruned (keeping at most 2).
        thread::sleep(Duration::from_millis(20));
        fs::write(src.join("agent-runner.mjs"), b"export const v = 2;").unwrap();
        let second = stage_runtime_into_dir(&src, &fake_node, &data).expect("stage 2");
        assert_ne!(second.runtime_hash, first.runtime_hash);

        thread::sleep(Duration::from_millis(20));
        fs::write(src.join("agent-runner.mjs"), b"export const v = 3;").unwrap();
        let third = stage_runtime_into_dir(&src, &fake_node, &data).expect("stage 3");
        assert_ne!(third.runtime_hash, second.runtime_hash);

        let kept: Vec<_> = fs::read_dir(data.join("runtimes"))
            .unwrap()
            .flatten()
            .filter(|e| e.path().is_dir())
            .collect();
        assert_eq!(kept.len(), MAX_RETAINED_RUNTIME_VERSIONS);
        assert!(third.runner_path.is_file());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_swap_helper_atomically_replaces_bundle_and_cleans_manifest() {
        let dir = tempdir().expect("temp dir");
        let target = dir.path().join("Keyline Dev.app");
        let staged = dir.path().join(".Keyline Dev.staged.app");
        let backup = dir.path().join(".Keyline.previous.app");
        let manifest = dir.path().join("staged-update.json");

        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("version.txt"), b"old").unwrap();
        fs::create_dir_all(&staged).unwrap();
        fs::write(staged.join("version.txt"), b"new").unwrap();
        let update: StagedUpdateManifest = serde_json::from_value(json!({
            "updateId": "test-update",
            "stagedBundlePath": staged,
            "targetBundlePath": target,
            "bundleId": "dev.keyline.launcher.dev",
            "agentRuntimeHash": "test",
        }))
        .unwrap();
        fs::write(&manifest, serde_json::to_vec(&update).unwrap()).unwrap();
        let mut stale = update.clone();
        stale.update_id = "previous-update".into();
        assert!(claim_dev_swap(&stale, &manifest, dir.path()).is_err());
        let guard = claim_dev_swap(&update, &manifest, dir.path()).unwrap();

        // Spawn a short-lived dummy process so swap helper waits for it to exit first.
        let mut sleeper = Command::new("/bin/sleep").arg("0.5").spawn().unwrap();
        let old_pid = sleeper.id();

        spawn_macos_swap_helper(
            old_pid,
            &staged,
            &target,
            &backup,
            &manifest,
            None,
            true,
            Some(guard),
        )
        .expect("spawn swap helper");
        // The helper, not this test process, must now exclude dev:mac.
        let competing = Command::new("/usr/bin/lockf")
            .args(["-k", "-t", "0"])
            .arg(dir.path().join(".keyline-dev-build.lock"))
            .arg("/usr/bin/true")
            .status()
            .unwrap();
        assert_eq!(competing.code(), Some(75));
        let _ = sleeper.wait();

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if fs::read_to_string(target.join("version.txt"))
                .ok()
                .as_deref()
                == Some("new")
                && !staged.exists()
                && !backup.exists()
                && !manifest.exists()
            {
                return;
            }
            thread::sleep(Duration::from_millis(40));
        }
        panic!(
            "swap helper did not finish cleanly: target={:?}, staged={}, backup={}, manifest={}",
            fs::read_to_string(target.join("version.txt")),
            staged.exists(),
            backup.exists(),
            manifest.exists()
        );
    }
}
