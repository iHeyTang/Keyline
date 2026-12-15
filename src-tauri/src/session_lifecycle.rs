use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const SESSION_FILE_NAME: &str = "app-session.json";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppSessionRecord {
    pub session_id: String,
    pub pid: u32,
    pub started_at: u64,
    pub clean_exit: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exited_at: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LaunchExitDetection {
    pub previous_exit_abnormal: bool,
    pub previous_session_id: Option<String>,
    pub previous_started_at: Option<u64>,
    pub previous_exited_at: Option<u64>,
    pub current_session_id: String,
    pub current_pid: u32,
    pub current_started_at: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct WorkerLaunchContext {
    pub launch_session_id: String,
    pub abnormal_exit_reason: Option<&'static str>,
    pub previous_session_id: Option<String>,
    pub previous_started_at: Option<u64>,
}

#[derive(Default)]
pub(crate) struct SessionLifecycleState {
    inner: Mutex<Option<SessionRuntime>>,
}

struct SessionRuntime {
    dir: PathBuf,
    detection: LaunchExitDetection,
}

impl SessionLifecycleState {
    pub(crate) fn initialize(&self, app: &AppHandle) -> Result<LaunchExitDetection, String> {
        let dir = session_directory(app)?;
        let now_ms = now_epoch_millis();
        let pid = std::process::id();
        let session_id = Uuid::new_v4().to_string();
        let detection = initialize_in_dir(&dir, pid, now_ms, session_id)?;
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(SessionRuntime {
            dir,
            detection: detection.clone(),
        });
        Ok(detection)
    }

    pub(crate) fn mark_clean_exit(&self) {
        let snapshot = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().map(|rt| (rt.dir.clone(), rt.detection.clone()))
        };
        if let Some((dir, detection)) = snapshot {
            if let Err(error) = mark_clean_exit_in_dir(&dir, &detection, now_epoch_millis()) {
                eprintln!("Could not persist clean app exit state: {error}");
            }
        }
    }

    pub(crate) fn worker_launch_context(&self, generation: u64) -> Option<WorkerLaunchContext> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let runtime = guard.as_ref()?;
        Some(build_worker_launch_context(&runtime.detection, generation))
    }
}

pub(crate) fn build_worker_launch_context(
    detection: &LaunchExitDetection,
    generation: u64,
) -> WorkerLaunchContext {
    if generation == 0 {
        if detection.previous_exit_abnormal {
            WorkerLaunchContext {
                launch_session_id: detection.current_session_id.clone(),
                abnormal_exit_reason: Some("app_crash"),
                previous_session_id: detection.previous_session_id.clone(),
                previous_started_at: detection.previous_started_at,
            }
        } else {
            WorkerLaunchContext {
                launch_session_id: detection.current_session_id.clone(),
                abnormal_exit_reason: None,
                previous_session_id: detection.previous_session_id.clone(),
                previous_started_at: detection.previous_started_at,
            }
        }
    } else {
        WorkerLaunchContext {
            launch_session_id: detection.current_session_id.clone(),
            abnormal_exit_reason: Some("worker_crash"),
            previous_session_id: Some(detection.current_session_id.clone()),
            previous_started_at: Some(detection.current_started_at),
        }
    }
}

fn session_directory(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("agent");
    ensure_private_dir(&dir)?;
    Ok(dir)
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir).map_err(|e| e.to_string())
}

fn now_epoch_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn write_record_atomic(dir: &Path, record: &AppSessionRecord) -> Result<(), String> {
    ensure_private_dir(dir)?;
    let target = dir.join(SESSION_FILE_NAME);
    let tmp = dir.join(format!(
        "{SESSION_FILE_NAME}.tmp.{}.{}",
        record.pid,
        Uuid::new_v4().simple()
    ));
    let payload = serde_json::to_vec_pretty(record).map_err(|e| e.to_string())?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let write_res = options
        .open(&tmp)
        .and_then(|mut file| {
            file.write_all(&payload)?;
            file.sync_all()
        })
        .map_err(|e| e.to_string());
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        return Err(err.to_string());
    }
    Ok(())
}

pub(crate) fn initialize_in_dir(
    dir: &Path,
    pid: u32,
    now_ms: u64,
    session_id: String,
) -> Result<LaunchExitDetection, String> {
    let target = dir.join(SESSION_FILE_NAME);
    let previous = fs::read_to_string(&target)
        .ok()
        .and_then(|raw| serde_json::from_str::<AppSessionRecord>(&raw).ok());

    let (previous_exit_abnormal, previous_session_id, previous_started_at, previous_exited_at) =
        match previous {
            Some(prev) => (
                !prev.clean_exit,
                Some(prev.session_id),
                Some(prev.started_at),
                prev.exited_at,
            ),
            None => (false, None, None, None),
        };

    let current = AppSessionRecord {
        session_id: session_id.clone(),
        pid,
        started_at: now_ms,
        clean_exit: false,
        exited_at: None,
    };
    write_record_atomic(dir, &current)?;

    Ok(LaunchExitDetection {
        previous_exit_abnormal,
        previous_session_id,
        previous_started_at,
        previous_exited_at,
        current_session_id: session_id,
        current_pid: pid,
        current_started_at: now_ms,
    })
}

pub(crate) fn mark_clean_exit_in_dir(
    dir: &Path,
    detection: &LaunchExitDetection,
    exited_at_ms: u64,
) -> Result<(), String> {
    let record = AppSessionRecord {
        session_id: detection.current_session_id.clone(),
        pid: detection.current_pid,
        started_at: detection.current_started_at,
        clean_exit: true,
        exited_at: Some(exited_at_ms),
    };
    write_record_atomic(dir, &record)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn detects_fresh_install_clean_exit_and_abnormal_exit() {
        let dir = tempdir().expect("temp dir");

        // 1. Fresh launch: no prior file -> clean launch.
        let launch1 = initialize_in_dir(dir.path(), 1001, 1_700_000_000_000, "sess-1".into())
            .expect("launch 1");
        assert!(!launch1.previous_exit_abnormal);
        assert_eq!(launch1.previous_session_id, None);
        let ctx1 = build_worker_launch_context(&launch1, 0);
        assert_eq!(ctx1.abnormal_exit_reason, None);

        // Mid-session worker respawn reports worker_crash.
        let respawn_ctx = build_worker_launch_context(&launch1, 1);
        assert_eq!(respawn_ctx.abnormal_exit_reason, Some("worker_crash"));
        assert_eq!(respawn_ctx.previous_session_id.as_deref(), Some("sess-1"));

        // 2. Normal exit -> next launch is clean.
        mark_clean_exit_in_dir(dir.path(), &launch1, 1_700_000_060_000).expect("clean exit 1");
        let launch2 = initialize_in_dir(dir.path(), 1002, 1_700_000_120_000, "sess-2".into())
            .expect("launch 2");
        assert!(!launch2.previous_exit_abnormal);
        assert_eq!(launch2.previous_session_id.as_deref(), Some("sess-1"));
        assert_eq!(launch2.previous_exited_at, Some(1_700_000_060_000));
        let ctx2 = build_worker_launch_context(&launch2, 0);
        assert_eq!(ctx2.abnormal_exit_reason, None);

        // 3. Abnormal exit (no mark_clean_exit_in_dir) -> next launch detects app_crash.
        let launch3 = initialize_in_dir(dir.path(), 1003, 1_700_000_240_000, "sess-3".into())
            .expect("launch 3");
        assert!(launch3.previous_exit_abnormal);
        assert_eq!(launch3.previous_session_id.as_deref(), Some("sess-2"));
        assert_eq!(launch3.previous_started_at, Some(1_700_000_120_000));
        let ctx3 = build_worker_launch_context(&launch3, 0);
        assert_eq!(ctx3.abnormal_exit_reason, Some("app_crash"));
        assert_eq!(ctx3.previous_session_id.as_deref(), Some("sess-2"));
        assert_eq!(ctx3.previous_started_at, Some(1_700_000_120_000));

        // 4. Clean exit after crash recovery -> launch 4 is clean again.
        mark_clean_exit_in_dir(dir.path(), &launch3, 1_700_000_300_000).expect("clean exit 3");
        let launch4 = initialize_in_dir(dir.path(), 1004, 1_700_000_360_000, "sess-4".into())
            .expect("launch 4");
        assert!(!launch4.previous_exit_abnormal);
    }

    #[test]
    fn tolerates_corrupted_session_file_without_false_crash() {
        let dir = tempdir().expect("temp dir");
        fs::write(dir.path().join(SESSION_FILE_NAME), b"{not valid json").expect("write bad json");

        let launch = initialize_in_dir(dir.path(), 2001, 1_700_000_500_000, "sess-ok".into())
            .expect("launch recovers from bad json");
        assert!(!launch.previous_exit_abnormal);
        assert_eq!(launch.previous_session_id, None);
    }
}
