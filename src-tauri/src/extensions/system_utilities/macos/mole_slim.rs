use super::{
    capture_read, capture_streamed, check_tool_capability, confirm, ensure_active, friendly,
    mole_installation,
    mole_tasks::{find_mole_script, source_command},
    never_cancelled, Channel, ToolCapability, INVENTORY_LIMIT, MOLE_ID, MOLE_SCAN_TIMEOUT,
    PREVIEW_TTL,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewWindow};
use uuid::Uuid;

static REVIEW: Mutex<Option<Review>> = Mutex::new(None);

#[derive(Serialize)]
struct Candidate {
    path: String,
    name: String,
    bytes: u64,
    #[serde(rename = "iconDataUrl", skip_serializing_if = "Option::is_none")]
    icon_data_url: Option<String>,
    #[serde(skip)]
    identity: String,
    #[serde(skip)]
    team: String,
    #[serde(skip)]
    digest: String,
}

#[derive(Serialize)]
struct ScanIssue<'a> {
    path: &'a str,
    reason: &'static str,
}

struct Review {
    token: String,
    created: Instant,
    script: PathBuf,
    version: String,
    candidates: Vec<Candidate>,
}

pub(super) fn apple_silicon() -> bool {
    cfg!(target_arch = "aarch64")
        || std::process::Command::new("/usr/sbin/sysctl")
            .args(["-n", "hw.optional.arm64"])
            .output()
            .is_ok_and(|output| output.status.success() && output.stdout.starts_with(b"1"))
}

pub(super) fn script_for(executable: &Path) -> Option<PathBuf> {
    find_mole_script(executable, "slim.sh", |body| {
        body.contains(r#"if [[ "${MOLE_TEST_MODE:-0}" != "1" ]]; then"#)
            && [
                "collect_slim_candidates()",
                "slim_preflight()",
                "slim_app_roots()",
                "slim_skip_reason()",
                "slim_signing_team()",
                "SLIM_SCAN_GATEKEEPER_TIMEOUT_SEC",
                "slim_one_app()",
                "slim_plan_app()",
                "SLIM_APP_IDENTITIES",
                "SLIM_FAILED_REASONS",
            ]
            .iter()
            .all(|marker| body.contains(marker))
    })
    .ok()
    .flatten()
}

fn fields(output: &str, width: usize) -> Result<Vec<&str>, String> {
    if output.is_empty() {
        return Ok(Vec::new());
    }
    let fields: Vec<_> = output
        .strip_suffix('\0')
        .ok_or("Mole 返回的数据不完整。")?
        .split('\0')
        .collect();
    if fields.len() % width != 0 {
        return Err("Mole 返回的数据不完整。".into());
    }
    Ok(fields)
}

fn inspect_app(script: &Path, path: &str, limit: Duration) -> Result<Option<Candidate>, String> {
    let mut command = source_command(include_str!("mole_slim.sh"), script);
    command.args(["probe", path]).env("MO_NO_OPLOG", "1");
    let output = capture_read(command, 16384, limit, &never_cancelled, "检查应用超时。")?
        .require_success("检查可精简空间")?;
    if output.truncated {
        return Err("Mole 返回的应用信息超出读取上限。".into());
    }
    let entry = fields(&output.stdout, 6)?;
    if entry.is_empty() {
        return Ok(None);
    }
    let [reported, name, bytes, identity, team, digest] = entry.as_slice() else {
        return Err("Mole 返回的应用信息无效。".into());
    };
    let bytes = bytes
        .parse::<u64>()
        .map_err(|_| "Mole 返回的应用大小无效。")?;
    if path != *reported
        || identity.is_empty()
        || team.is_empty()
        || digest.len() != 64
        || bytes == 0
    {
        return Err("Mole 返回的应用信息无效。".into());
    }
    Ok(Some(Candidate {
        path: path.into(),
        name: (*name).into(),
        bytes,
        icon_data_url: None,
        identity: (*identity).into(),
        team: (*team).into(),
        digest: (*digest).into(),
    }))
}

pub(super) fn scan(updates: Option<&Channel<String>>) -> Result<Value, String> {
    *REVIEW.lock().map_err(friendly)? = None;
    let (executable, version) = mole_installation().ok_or("请先安装 Mole。")?;
    let script = script_for(&executable).ok_or("当前版本的 Mole 不支持在这里扫描应用。")?;
    let mut command = source_command(include_str!("mole_slim.sh"), &script);
    command.arg("inventory").env("MO_NO_OPLOG", "1");
    let output = capture_read(
        command,
        INVENTORY_LIMIT,
        Duration::from_secs(20),
        &never_cancelled,
        "读取应用清单超时。",
    )?
    .require_success("读取已安装应用")?;
    if output.truncated {
        return Err("应用清单超出读取上限。".into());
    }
    let mut paths = fields(&output.stdout, 1)?;
    paths.retain(|path| {
        Path::new(path).is_absolute() && Path::new(path).extension().is_some_and(|ext| ext == "app")
    });
    paths.sort_unstable();
    paths.dedup();

    let index = AtomicUsize::new(0);
    let started = Instant::now();
    let mut candidates = Vec::new();
    let mut issues = Vec::new();
    thread::scope(|scope| -> Result<(), String> {
        let workers: Vec<_> = (0..paths.len().min(4))
            .map(|_| {
                scope.spawn(|| {
                    let mut found = Vec::new();
                    let mut issues = Vec::new();
                    while let Some(path) = paths.get(index.fetch_add(1, Ordering::Relaxed)) {
                        let limit = MOLE_SCAN_TIMEOUT
                            .saturating_sub(started.elapsed())
                            .min(Duration::from_secs(40));
                        if limit.is_zero() {
                            issues.push(ScanIssue {
                                path,
                                reason: "本轮扫描已达到时间上限",
                            });
                            continue;
                        }
                        if let Some(updates) = updates {
                            let _ = updates.send(format!("正在检查应用: {path}"));
                        }
                        match inspect_app(&script, path, limit) {
                            Ok(Some(candidate)) => {
                                if let Some(updates) = updates {
                                    let _ = updates.send(format!("找到可精简应用: {path}"));
                                }
                                found.push(candidate);
                            }
                            Ok(None) => {}
                            Err(error) => {
                                let reason = if error.starts_with("检查应用超时。") {
                                    "检查超时"
                                } else {
                                    "读取应用信息失败"
                                };
                                issues.push(ScanIssue { path, reason });
                            }
                        }
                    }
                    (found, issues)
                })
            })
            .collect();
        for worker in workers {
            let (found, incomplete) = worker.join().map_err(|_| "扫描应用时出现错误。")?;
            candidates.extend(found);
            issues.extend(incomplete);
        }
        Ok(())
    })?;
    candidates.sort_by(|a, b| b.bytes.cmp(&a.bytes).then(a.name.cmp(&b.name)));
    for candidate in &mut candidates {
        candidate.icon_data_url = crate::platform::application_icon(Path::new(&candidate.path));
    }

    let token = Uuid::new_v4().to_string();
    issues.sort_by_key(|issue| issue.path);
    let response = json!({ "token": token, "rows": candidates, "issues": issues });
    *REVIEW.lock().map_err(friendly)? = Some(Review {
        token,
        created: Instant::now(),
        script,
        version,
        candidates,
    });
    Ok(response)
}

pub(super) fn apply(
    window: &WebviewWindow,
    token: &str,
    paths: &[String],
    cancelled: &dyn Fn() -> bool,
    updates: Option<&Channel<String>>,
) -> Result<Value, String> {
    let mut guard = REVIEW.lock().map_err(friendly)?;
    let expired = "应用清单已失效，请重新扫描。";
    let review = guard
        .as_ref()
        .filter(|review| review.token == token && review.created.elapsed() < PREVIEW_TTL)
        .ok_or(expired)?;
    if paths.is_empty()
        || paths.len() > 256
        || paths.iter().collect::<HashSet<_>>().len() != paths.len()
    {
        return Err("请选择有效的应用。".into());
    }
    let selected: Vec<_> = paths
        .iter()
        .map(|path| {
            review
                .candidates
                .iter()
                .find(|candidate| candidate.path == *path)
                .ok_or("所选应用已不在扫描清单里。")
        })
        .collect::<Result<_, _>>()?;
    let names = selected
        .iter()
        .take(6)
        .map(|app| app.name.as_str())
        .collect::<Vec<_>>()
        .join("、");
    let count = if selected.len() > 6 {
        format!("等 {} 个应用", selected.len())
    } else {
        String::new()
    };
    if !confirm(
        window,
        "精简所选应用？",
        format!("{names}{count}\n\nMole 会验证精简后的应用，再将原版移到废纸篓。"),
        "精简应用",
    )? {
        return Ok(json!({ "cancelled": true }));
    }
    check_tool_capability(window.app_handle(), MOLE_ID, ToolCapability::MoleManage)?;
    ensure_active(cancelled)?;
    let (executable, version) = mole_installation().ok_or(expired)?;
    if review.created.elapsed() >= PREVIEW_TTL
        || review.version != version
        || script_for(&executable).as_ref() != Some(&review.script)
    {
        return Err(expired.into());
    }
    let mut command = source_command(include_str!("mole_slim.sh"), &review.script);
    command.arg("apply");
    for app in selected {
        command.args([
            &app.path,
            &app.bytes.to_string(),
            &app.identity,
            &app.team,
            &app.digest,
        ]);
    }
    guard.take();
    drop(guard);
    let output = capture_streamed(command, INVENTORY_LIMIT, Stdio::null(), None, None, updates)?;
    let completed = fields(&output.stdout, 3)?
        .chunks_exact(3)
        .map(|entry| {
            json!({
                "path": entry[0],
                "bytes": entry[1].parse::<u64>().unwrap_or(0),
                "reason": entry[2],
            })
        })
        .collect::<Vec<_>>();
    let mut result = json!({ "rows": completed, "code": output.code, "output": output.stderr });
    if output.truncated || completed.len() != paths.len() {
        result["code"] = json!(1);
    }
    Ok(result)
}
