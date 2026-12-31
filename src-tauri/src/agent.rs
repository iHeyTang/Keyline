use std::{
    collections::{HashMap, VecDeque},
    fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant, UNIX_EPOCH},
};

use std::net::Shutdown;
#[cfg(not(unix))]
use std::net::{Ipv4Addr, SocketAddrV4, TcpStream};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
#[cfg(unix)]
use std::os::unix::net::UnixStream;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use base64::{engine::general_purpose::STANDARD, Engine};
use crossbeam_channel::{
    bounded, select_biased, RecvTimeoutError, SendTimeoutError, Sender, TryRecvError,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{
    http::{header, Method, Request, Response, StatusCode},
    AppHandle, Emitter, Manager, State, WebviewWindow,
};
use tauri_plugin_dialog::DialogExt;

use crate::{
    context::{ContextFile, ContextImage, ContextSnapshot},
    credentials,
    file_dialogs as files,
};

const ACK_TIMEOUT: Duration = Duration::from_secs(15);
const IO_RPC_TIMEOUT: Duration = Duration::from_secs(45);
const LONG_RPC_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_PENDING_RPC_REQUESTS: usize = 64;
const RPC_WRITE_QUEUE_CAPACITY: usize = 64;
const RPC_WRITE_ENQUEUE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_RPC_LINE: usize = 48 * 1024 * 1024;
const MAX_ATTACHMENTS: usize = 6;
const MAX_CONTEXT_GRANTS: usize = 12;
const MAX_INLINE_BASE64_UPLOAD_BYTES: usize = 16 * 1024 * 1024;
const MAX_PENDING_CHUNKED_UPLOADS: usize = 16;
const MAX_UPLOAD_CHUNK_BYTES: usize = 16 * 1024 * 1024;
const MAX_DROPPED_IMAGE_PREVIEW_BYTES: u64 = 8 * 1024 * 1024;
const MAX_DROPPED_TEXT_EXCERPT_READ_BYTES: usize = 64 * 1024;
const MAX_DRAFT_ATTACHMENT_READ_CHUNK: usize = 512 * 1024;
#[allow(dead_code)]
const MAX_TOOL_CALLS: usize = 4;
const BACKGROUND_TICK_INTERVAL: Duration = Duration::from_secs(3);
const BACKGROUND_RETRY_INTERVAL: Duration = Duration::from_secs(30);
const MAX_SKILL_BYTES: usize = 64 * 1024;
fn worker_error() -> &'static str {
    crate::i18n::tr(
        "Agent 运行时已断开，请重新打开 Agent。",
        "The Agent runtime has disconnected. Please reopen Agent.",
    )
}

fn start_error() -> &'static str {
    crate::i18n::tr(
        "无法启动 Agent 运行时，请重新安装 Keyline。",
        "Unable to start the Agent runtime. Please reinstall Keyline.",
    )
}

fn protocol_error() -> &'static str {
    crate::i18n::tr(
        "Agent 运行时返回了无效数据。",
        "The Agent runtime returned invalid data.",
    )
}

pub(crate) const ARTIFACT_SCHEME: &str = "keyline-artifact";
const ARTIFACT_PATH_CACHE_MAX_ENTRIES: usize = 64;
const STREAM_MAX_RANGE_CHUNK: u64 = 8 * 1024 * 1024;
const STREAM_MAX_FULL_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Clone)]
struct CachedArtifactPath {
    id: String,
    mime_type: String,
    path: PathBuf,
}

struct PendingChunkedUpload {
    name: String,
    mime: String,
    path: PathBuf,
    file: fs::File,
    written: u64,
}

#[derive(Default)]
pub(crate) struct AgentState {
    runtime: Mutex<Runtime>,
    scheduler: Mutex<Option<Sender<()>>>,
    contexts: Mutex<VecDeque<ContextGrant>>,
    pending_uploads: Mutex<HashMap<String, PendingChunkedUpload>>,
    artifact_path_cache: Mutex<VecDeque<CachedArtifactPath>>,
    submitting: Mutex<()>,
    next_id: AtomicU64,
    worker_generation: AtomicU64,
    preserve_daemon_on_exit: AtomicBool,
    preserve_async_on_exit: AtomicBool,
}

#[derive(Default)]
struct Runtime {
    worker: Option<Worker>,
    closed: bool,
}

struct ContextGrant {
    context_id: String,
    image: Option<ContextImage>,
    files: Vec<ContextFile>,
}

struct Worker {
    daemon_pid: u32,
    #[cfg(unix)]
    socket_shutdown: Option<UnixStream>,
    #[cfg(not(unix))]
    socket_shutdown: Option<TcpStream>,
    client: Arc<Client>,
}

type Reply = Result<Value, String>;

struct Client {
    app: AppHandle,
    input: Sender<Vec<u8>>,
    stop: Sender<()>,
    pending: Mutex<HashMap<u64, Sender<Reply>>>,
    live: AtomicBool,
    // Stop, disconnect and the final native write all pass through this gate.
    stopped_runs: Mutex<VecDeque<String>>,
    #[allow(dead_code)]
    tool_count: AtomicUsize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SendRequest {
    request_id: String,
    text: String,
    #[serde(default)]
    attachments: Vec<DraftAttachment>,
    reply_to: Option<String>,
    task_id: Option<String>,
    topic_anchor_id: Option<String>,
    #[serde(flatten)]
    extra: serde_json::Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackgroundRequest {
    #[serde(flatten)]
    message: SendRequest,
    title: Option<String>,
    assignee_agent_id: Option<String>,
    reviewer_agent_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScheduleRequest {
    request_id: String,
    #[serde(flatten)]
    definition: ScheduleDefinition,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScheduleDefinition {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    org_id: Option<String>,
    title: String,
    text: String,
    starts_at: i64,
    time_zone: String,
    cadence: ScheduleCadence,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target_agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    channel_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum ScheduleCadence {
    Once,
    Hourly,
    Daily,
    Weekdays,
    Weekly,
}

#[derive(Clone, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum DraftAttachment {
    Context {
        #[serde(rename = "contextId")]
        context_id: String,
        id: String,
    },
    ArtifactRef {
        #[serde(rename = "artifactId")]
        artifact_id: String,
    },
    Upload {
        name: String,
        mime: String,
        base64: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StagedAttachment {
    name: String,
    mime_type: String,
    staged_path: String,
}

#[derive(Serialize)]
#[serde(untagged)]
enum PreparedAttachment {
    Staged(StagedAttachment),
    ArtifactId(String),
}

fn write_staged_bytes(destination: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = options.open(destination).map_err(|_| {
        crate::i18n::tr(
            "无法写入暂存附件文件。",
            "Unable to write staged attachment file.",
        )
        .to_owned()
    })?;
    if out.write_all(bytes).is_err() {
        drop(out);
        let _ = fs::remove_file(destination);
        return Err(crate::i18n::tr(
            "无法写入暂存附件文件。",
            "Unable to write staged attachment file.",
        )
        .into());
    }
    Ok(())
}

fn staged_uploads_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = data_directory(app)?.join("staged-uploads");
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&dir).map_err(|_| {
        crate::i18n::tr(
            "无法创建暂存附件目录。",
            "Unable to create staged attachments directory.",
        )
        .to_owned()
    })?;
    Ok(dir)
}

fn cleanup_staged_attachments(staged: &[PreparedAttachment]) {
    for item in staged {
        if let PreparedAttachment::Staged(file) = item {
            let _ = fs::remove_file(&file.staged_path);
        }
    }
}

enum NativeAttachment {
    Image(ContextImage),
    File(ContextFile),
}

impl AgentState {
    pub(crate) fn remember_context(&self, context_id: &str, snapshot: &ContextSnapshot) {
        if snapshot.selected_image.is_none() && snapshot.selected_files.is_empty() {
            return;
        }
        self.remember_grant(ContextGrant {
            context_id: context_id.to_owned(),
            image: snapshot.selected_image.clone(),
            files: snapshot.selected_files.clone(),
        });
    }

    fn remember_grant(&self, grant: ContextGrant) {
        let mut contexts = self.contexts.lock().unwrap_or_else(|e| e.into_inner());
        contexts.retain(|existing| existing.context_id != grant.context_id);
        contexts.push_back(grant);
        while contexts.len() > MAX_CONTEXT_GRANTS {
            contexts.pop_front();
        }
    }

    fn attachment(&self, context_id: &str, id: &str) -> Result<NativeAttachment, String> {
        let contexts = self.contexts.lock().map_err(|_| worker_error())?;
        let grant = contexts
            .iter()
            .find(|grant| grant.context_id == context_id)
            .ok_or_else(|| {
                crate::i18n::tr(
                    "随境附件已失效，请重新选择。",
                    "Context attachment has expired. Please select it again.",
                )
            })?;
        if let Some(image) = grant.image.as_ref().filter(|image| image.id == id) {
            return Ok(NativeAttachment::Image(image.clone()));
        }
        grant
            .files
            .iter()
            .find(|file| file.id == id)
            .cloned()
            .map(NativeAttachment::File)
            .ok_or_else(|| {
                crate::i18n::tr(
                    "随境附件已失效，请重新选择。",
                    "Context attachment has expired. Please select it again.",
                )
                .into()
            })
    }

    fn consume_attachments(&self, draft: &[DraftAttachment]) {
        let mut contexts = self.contexts.lock().unwrap_or_else(|e| e.into_inner());
        for attachment in draft {
            let DraftAttachment::Context { context_id, id } = attachment else {
                continue;
            };
            if let Some(grant) = contexts
                .iter_mut()
                .find(|grant| grant.context_id == *context_id)
            {
                if grant.image.as_ref().is_some_and(|image| image.id == *id) {
                    grant.image = None;
                }
                grant.files.retain(|file| file.id != *id);
            }
        }
        contexts.retain(|grant| grant.image.is_some() || !grant.files.is_empty());
    }

    fn stage_attachment_to_dir(
        &self,
        staged_dir: &std::path::Path,
        draft: &DraftAttachment,
    ) -> Result<PreparedAttachment, String> {
        if let DraftAttachment::ArtifactRef { artifact_id } = draft {
            if !valid_id(artifact_id) {
                return Err(crate::i18n::tr("附件标识无效。", "Invalid attachment ID.").into());
            }
            return Ok(PreparedAttachment::ArtifactId(artifact_id.clone()));
        }
        let dest = staged_dir.join(format!("upload-{}", uuid::Uuid::new_v4()));
        let (name, mime_type) = match draft {
            DraftAttachment::ArtifactRef { .. } => unreachable!(),
            DraftAttachment::Context { context_id, id } => match self.attachment(context_id, id)? {
                NativeAttachment::Image(image) => {
                    if image.bytes.is_empty() {
                        return Err(
                            crate::i18n::tr("附件内容为空。", "Attachment content is empty.").into(),
                        );
                    }
                    write_staged_bytes(&dest, &image.bytes)?;
                    (image.name, image.mime.to_owned())
                }
                NativeAttachment::File(file) => {
                    file.copy_to(&dest)?;
                    (file.name, file.mime)
                }
            },
            DraftAttachment::Upload { name, mime, base64 } => {
                if base64.len() > MAX_INLINE_BASE64_UPLOAD_BYTES.div_ceil(3) * 4 {
                    return Err(crate::i18n::tr(
                        "内联图片附件不能超过 16 MB，请改用文件选择或拖入上传。",
                        "Inline image attachments cannot exceed 16 MB. Please use the file picker or drag-and-drop to upload.",
                    )
                    .into());
                }
                let bytes = STANDARD.decode(base64).map_err(|_| {
                    crate::i18n::tr("附件编码无效。", "Invalid attachment encoding.")
                })?;
                if bytes.is_empty() {
                    return Err(
                        crate::i18n::tr("附件内容为空。", "Attachment content is empty.").into(),
                    );
                }
                if bytes.len() > MAX_INLINE_BASE64_UPLOAD_BYTES {
                    return Err(crate::i18n::tr(
                        "内联图片附件不能超过 16 MB，请改用文件选择或拖入上传。",
                        "Inline image attachments cannot exceed 16 MB. Please use the file picker or drag-and-drop to upload.",
                    )
                    .into());
                }
                write_staged_bytes(&dest, &bytes)?;
                (name.clone(), mime.clone())
            }
        };
        Ok(PreparedAttachment::Staged(StagedAttachment {
            name: files::sanitize_name(&name),
            mime_type: normalized_mime(&mime_type),
            staged_path: dest.to_string_lossy().into_owned(),
        }))
    }

    fn stage_attachments(
        &self,
        app: &AppHandle,
        draft: &[DraftAttachment],
    ) -> Result<Vec<PreparedAttachment>, String> {
        if draft.is_empty() {
            return Ok(Vec::new());
        }
        let needs_dir = draft
            .iter()
            .any(|item| !matches!(item, DraftAttachment::ArtifactRef { .. }));
        let staged_dir = if needs_dir {
            Some(staged_uploads_dir(app)?)
        } else {
            None
        };
        let mut staged = Vec::with_capacity(draft.len());
        let fallback_dir = PathBuf::new();
        for attachment in draft {
            match self.stage_attachment_to_dir(staged_dir.as_deref().unwrap_or(&fallback_dir), attachment) {
                Ok(item) => staged.push(item),
                Err(error) => {
                    cleanup_staged_attachments(&staged);
                    return Err(error);
                }
            }
        }
        Ok(staged)
    }

    fn client(&self, app: &AppHandle) -> Result<Arc<Client>, String> {
        let mut runtime = self.runtime.lock().map_err(|_| worker_error())?;
        if runtime.closed {
            return Err(worker_error().into());
        }
        if runtime
            .worker
            .as_ref()
            .is_none_or(|worker| !worker.client.is_live())
        {
            runtime.worker.take();
            let generation = self.worker_generation.load(Ordering::Acquire);
            let launch_ctx = app
                .try_state::<crate::session_lifecycle::SessionLifecycleState>()
                .and_then(|state| state.worker_launch_context(generation));
            let started = Worker::start(app, launch_ctx.as_ref())?;
            self.worker_generation.fetch_add(1, Ordering::AcqRel);
            runtime.worker = Some(started);
        }
        runtime
            .worker
            .as_ref()
            .map(|worker| worker.client.clone())
            .ok_or_else(|| start_error().into())
    }

    fn call(&self, app: &AppHandle, method: &str, args: Value) -> Reply {
        let client = self.client(app)?;
        self.call_client(&client, method, args)
    }

    fn call_with_options(
        &self,
        app: &AppHandle,
        method: &str,
        args: Value,
        meta: Option<Value>,
        timeout_override: Option<Duration>,
    ) -> Reply {
        let client = self.client(app)?;
        self.call_client_with_options(&client, method, args, meta, timeout_override)
    }

    fn call_client(&self, client: &Client, method: &str, args: Value) -> Reply {
        self.call_client_with_options(client, method, args, None, None)
    }

    fn call_client_with_options(
        &self,
        client: &Client,
        method: &str,
        args: Value,
        meta: Option<Value>,
        timeout_override: Option<Duration>,
    ) -> Reply {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (reply, response) = bounded(1);
        {
            let mut pending = client.pending.lock().map_err(|_| worker_error())?;
            if !client.is_live() {
                return Err(worker_error().into());
            }
            if pending.len() >= MAX_PENDING_RPC_REQUESTS {
                return Err(crate::i18n::tr(
                    "Agent 正在处理其他操作，请稍后再试。",
                    "Agent is busy with another operation. Please try again shortly.",
                )
                .into());
            }
            pending.insert(id, reply);
        }
        let timeout = timeout_override.unwrap_or_else(|| rpc_timeout_for_method(method));
        let mut frame = json!({ "id": id, "method": method, "args": args });
        if let Some(meta_val) = meta {
            frame["meta"] = meta_val;
        }
        let result = client.write(frame).and_then(|()| {
            response
                .recv_timeout(timeout)
                .map_err(|error| match error {
                    RecvTimeoutError::Timeout => {
                        eprintln!(
                            "[keyline-agent] RPC timeout after {}s: method={}",
                            timeout.as_secs(),
                            method
                        );
                        rpc_timeout_error(method, timeout)
                    }
                    RecvTimeoutError::Disconnected => worker_error().into(),
                })?
        });
        if let Ok(mut pending) = client.pending.lock() {
            pending.remove(&id);
        }
        result
    }

    fn live_client(&self) -> Option<Arc<Client>> {
        let runtime = self.runtime.lock().ok()?;
        if runtime.closed {
            return None;
        }
        let worker = runtime.worker.as_ref()?;
        if !worker.client.is_live() {
            return None;
        }
        Some(worker.client.clone())
    }

    pub(crate) fn start_background_scheduler(&self, app: &AppHandle) -> Result<(), String> {
        let mut scheduler = self.scheduler.lock().map_err(|_| worker_error())?;
        if scheduler.is_some() {
            return Ok(());
        }
        let database = data_directory(app)?.join("agent.sqlite");
        let app = app.clone();
        let (stop, stopped) = bounded(1);
        thread::Builder::new()
            .name("keyline-agent-scheduler".into())
            .spawn(move || {
                let agent = app.state::<AgentState>();
                let mut connection_retry_at = Instant::now();
                while matches!(stopped.try_recv(), Err(TryRecvError::Empty)) {
                    // A new installation can stay idle until the Agent is first used.
                    let delay = if database.is_file() {
                        match agent.background_tick(&app, &mut connection_retry_at) {
                            Ok(()) => BACKGROUND_TICK_INTERVAL,
                            Err(_) => BACKGROUND_RETRY_INTERVAL,
                        }
                    } else {
                        BACKGROUND_TICK_INTERVAL
                    };
                    if !matches!(stopped.recv_timeout(delay), Err(RecvTimeoutError::Timeout)) {
                        break;
                    }
                }
            })
            .map_err(|_| start_error())?;
        *scheduler = Some(stop);
        Ok(())
    }

    fn background_tick(
        &self,
        app: &AppHandle,
        _connection_retry_at: &mut Instant,
    ) -> Result<(), String> {
        let client = self.client(app)?;
        let _ = self.call_client(&client, "background_tick", json!({}))?;
        Ok(())
    }

    pub(crate) fn set_exit_behavior(&self, preserve_daemon: bool, preserve_async: bool) {
        self.preserve_daemon_on_exit
            .store(preserve_daemon, Ordering::Release);
        self.preserve_async_on_exit
            .store(preserve_async, Ordering::Release);
    }

    pub(crate) fn shutdown(&self) {
        let preserve_daemon = self.preserve_daemon_on_exit.load(Ordering::Acquire);
        let preserve_async = self.preserve_async_on_exit.load(Ordering::Acquire);
        let scheduler = self
            .scheduler
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        let worker = {
            let mut runtime = self.runtime.lock().unwrap_or_else(|e| e.into_inner());
            runtime.closed = true;
            runtime.worker.take()
        };
        drop(scheduler);
        if let Some(worker) = worker {
            if preserve_daemon {
                // UI-only hot swap: detach cleanly and keep the detached Agent daemon running.
                drop(worker);
            } else {
                let daemon_pid = worker.daemon_pid;
                if worker.client.is_live() {
                    let _ = self.call_client(
                        &worker.client,
                        "daemon_shutdown",
                        json!({
                            "preserveAsyncCommands": preserve_async,
                            "reason": "app_exit",
                        }),
                    );
                }
                drop(worker);
                wait_or_terminate_daemon_pid(daemon_pid, Duration::from_millis(2_500));
            }
        }
        if !preserve_daemon {
            credentials::ephemeral_secret_purge_all();
        }
    }

    pub(crate) fn hot_restart_worker(&self, app: &AppHandle) -> Result<(), String> {
        let old_worker = {
            let mut runtime = self.runtime.lock().map_err(|_| worker_error())?;
            if runtime.closed {
                return Err(worker_error().into());
            }
            runtime.worker.take()
        };
        if let Some(worker) = old_worker {
            let daemon_pid = worker.daemon_pid;
            if worker.client.is_live() {
                let _ = self.call_client(
                    &worker.client,
                    "daemon_shutdown",
                    json!({
                        "preserveAsyncCommands": true,
                        "reason": "ota_runtime_swap",
                    }),
                );
            }
            drop(worker);
            wait_or_terminate_daemon_pid(daemon_pid, Duration::from_millis(3_500));
        }

        let boot_new = || -> Result<(), String> {
            let client = self.client(app)?;
            let _ = self.call_client(&client, "daemon_ping", json!({}))?;
            Ok(())
        };

        match boot_new() {
            Ok(()) => {
                if let Some(ota) = app.try_state::<crate::ota::HotUiAssetState>() {
                    let _ = ota.mark_runtime_healthy();
                }
                Ok(())
            }
            Err(boot_err) => {
                eprintln!("[keyline-ota] New runtime failed health check ({boot_err}); attempting rollback");
                if let (Some(ota), Ok(data_dir)) = (
                    app.try_state::<crate::ota::HotUiAssetState>(),
                    data_directory(app),
                ) {
                    if ota.rollback_trial_runtime(&data_dir).unwrap_or(false) {
                        if let Ok(mut runtime) = self.runtime.lock() {
                            runtime.worker.take();
                        }
                        let _ = boot_new();
                    }
                }
                Err(boot_err)
            }
        }
    }
}

pub(crate) fn notify_browser_native_event(app: &AppHandle, event: Value) {
    let agent = app.state::<AgentState>();
    let Some(client) = agent.live_client() else {
        return;
    };
    let _ = agent.call_client(&client, "browser_native_event", event);
}

fn timeout_from_class(class: Option<&str>) -> Option<Duration> {
    match class?.trim() {
        "ack" => Some(ACK_TIMEOUT),
        "io" => Some(IO_RPC_TIMEOUT),
        "long" => Some(LONG_RPC_TIMEOUT),
        "extended" => Some(Duration::from_secs(150)),
        _ => None,
    }
}

fn rpc_timeout_for_method(method: &str) -> Duration {
    match method {
        // A revision trial runs two isolated versions with the same input.
        "proactive_revision" => Duration::from_secs(135),
        // Long-running remote installs/sync, runtime discovery/quota/updates,
        // LLM sandbox & quick-run (up to 95s), micro-tool execution (up to 60s),
        // browser creation/navigation, and full v2 backup/snapshot/git-sync archives.
        "skills_remote_browse"
        | "skill_install_remote"
        | "skills_check_updates"
        | "skill_sync_upstream"
        | "skills_sync_all_upstream"
        | "runtime_check_updates"
        | "runtime_auth_status"
        | "runtime_quota_status"
        | "runtime_discover"
        | "browser_tab_create"
        | "browser_tab_reopen"
        | "plugin_capability_invoke"
        | "plugin_capability_decide"
        | "plugin_capability_open"
        | "plugin_capability_refresh"
        | "plugin_capability_reference"
        | "browser_tab_navigate"
        | "context_quick_run"
        | "partner_sandbox_test"
        | "proactive_draft_preview"
        | "proactive_tool"
        | "tool_run"
        | "tool_chain_run"
        | "micro_tool_test"
        | "workspace_backup_export_v2"
        | "workspace_backup_inspect_v2"
        | "workspace_backup_restore_v2"
        | "workspace_snapshot_create"
        | "workspace_snapshot_restore"
        | "workspace_sync_run"
        | "personal_file_upload"
        | "personal_resource_download"
        | "team_file_upload"
        | "cloud_remote_workspace"
        | "cloud_workstation_dispatch" => LONG_RPC_TIMEOUT,

        // External CLI/network/git/AppleScript/draft RPCs whose internal timeouts
        // sit around 10–30s or perform multi-step disk/git/network I/O.
        "runtime_probe"
        | "runtime_setup_path"
        | "runtime_install_start"
        | "runtime_models"
        | "runtime_keyline_model_set"
        | "runtime_slot_create"
        | "runtime_slot_update"
        | "runtime_terminal_login_command"
        | "mcp_server_test"
        | "endpoint_sync_now"
        | "connector_test"
        | "connector_qr_begin"
        | "connector_qr_poll"
        | "connector_qr_cancel"
        | "connector_sync_now"
        | "connector_sync_chats"
        | "connector_send_to_channel"
        | "connector_digest_now"
        | "connector_channel_set_linked_projects"
        | "connector_channel_history_search"
        | "plugin_inspect"
        | "plugin_import"
        | "plugin_capability_auth"
        | "plugin_capability_subscription"
        | "feishu_oauth_poll"
        | "feishu_oauth_begin"
        | "plugin_toggle"
        | "plugin_uninstall"
        | "plugin_sidecar_install"
        | "plugin_sidecar_status"
        | "plugin_sidecar_install_cancel"
        | "plugin_sidecar_install_list"
        | "plugin_rpc"
        | "plugin_action_invoke"
        | "execution_backend_probe"
        | "execution_backend_port_forward"
        | "github_status"
        | "github_repos_list"
        | "github_gh_cli_inspect"
        | "github_gh_cli_import"
        | "github_watcher_poll_now"
        | "web_watcher_poll_now"
        | "watcher_scan_now"
        | "feishu_bitable_inspect"
        | "feishu_bitable_records"
        | "feishu_bitable_update_record"
        | "feishu_bitable_create_record"
        | "feishu_doc_comment"
        | "signal_flow_poll_now"
        | "signal_flow_dry_run"
        | "automation_delivery_retry"
        | "staged_action_execute"
        | "staged_actions_execute_batch"
        | "workspace_sync_test_connection"
        | "workspace_sync_conflict_resolve"
        | "cloud_auth_send_code"
        | "cloud_auth_verify_code"
        | "cloud_auth_oauth_start"
        | "cloud_auth_oauth_complete"
        | "cloud_entitlements_get"
        | "cloud_devices_refresh"
        | "cloud_device_remark"
        | "cloud_device_kick"
        | "matter_create"
        | "project_bootstrap_task"
        | "partner_architect_draft"
        | "partner_creation_start"
        | "partner_creation_action"
        | "automation_draft_from_text"
        | "micro_tool_draft"
        | "tool_a2ui_init"
        | "tool_a2ui_action"
        | "matter_workspace_diff"
        | "matter_workspace_apply"
        | "matter_workspace_discard"
        | "matter_set_workspace_path"
        | "matter_workspace_delivery_profile"
        | "matter_workspace_create_pr"
        | "matter_workspace_ci_checks"
        | "matter_workspace_undo_list"
        | "matter_workspace_undo_restore"
        | "matter_independent_verify"
        | "matter_review_action"
        | "workspace_migrate_legacy_chats"
        | "channel_rewind_to_run"
        | "workspace_files_search"
        | "workspace_backup_export"
        | "first_use_account"
        | "first_use_begin"
        | "workspace_backup_restore"
        | "browser_tab_activate"
        | "browser_tab_keep"
        | "workbench_reference_create"
        | "browser_reference_create"
        | "browser_tab_close"
        | "browser_tabs_close_scope"
        | "browser_tabs_close_all"
        | "browser_capture_view"
        | "browser_extract_context"
        | "browser_element_picker_start"
        | "browser_element_picker_poll"
        | "browser_element_picker_stop"
        | "browser_takeover_begin"
        | "browser_takeover_resume"
        | "apple_ecosystem_status"
        | "apple_calendar_events"
        | "apple_calendar_create"
        | "apple_reminders_list"
        | "apple_reminders_create"
        | "apple_mail_search"
        | "app_update_check"
        | "app_diagnostics_export"
        | "update_apply_now"
        | "abnormal_exit_recovery_resume" => IO_RPC_TIMEOUT,

        "daemon_shutdown" => Duration::from_secs(3),

        _ => ACK_TIMEOUT,
    }
}

fn rpc_timeout_error(method: &str, timeout: Duration) -> String {
    match method {
        "send"
        | "background_submit"
        | "matter_create"
        | "matter_instruct"
        | "project_bootstrap_task"
        | "stop"
        | "background_stop"
        | "matter_stop_turn"
        | "restart" => crate::i18n::tr(
            "Agent 未及时确认操作，请查看当前会话。",
            "Agent did not confirm the operation in time. Please check the current session.",
        )
        .into(),
        "channel_workspace_bundle"
        | "snapshot"
        | "background_snapshot"
        | "matter_list"
        | "matter_xray"
        | "matter_navigation"
        | "activity_feed"
        | "inbox_list" => {
            if crate::i18n::is_en() {
                format!(
                    "Workspace status refresh timed out ({}s, {}). Please try again later.",
                    timeout.as_secs(),
                    method
                )
            } else {
                format!(
                    "工作台状态刷新超时（{}s，{}），请稍后重试。",
                    timeout.as_secs(),
                    method
                )
            }
        }
        _ if timeout >= IO_RPC_TIMEOUT => {
            if crate::i18n::is_en() {
                format!(
                    "Operation timed out ({}s, {}). Check your network or external tool status and try again.",
                    timeout.as_secs(),
                    method
                )
            } else {
                format!(
                    "操作响应超时（{}s，{}），请检查网络或外部工具状态后重试。",
                    timeout.as_secs(),
                    method
                )
            }
        }
        _ => {
            if crate::i18n::is_en() {
                format!(
                    "Agent response timed out ({}s, {}). Please try again later.",
                    timeout.as_secs(),
                    method
                )
            } else {
                format!(
                    "Agent 响应超时（{}s，{}），请稍后重试。",
                    timeout.as_secs(),
                    method
                )
            }
        }
    }
}

fn normalized_mime(value: &str) -> String {
    match value.split_once('/') {
        Some((kind, subtype))
            if value.len() <= 127
                && [kind, subtype].iter().all(|part| {
                    !part.is_empty()
                        && part
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b".+-".contains(&byte))
                }) =>
        {
            value.to_ascii_lowercase()
        }
        _ => "application/octet-stream".into(),
    }
}

fn data_directory(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|_| start_error())?
        .join("agent"))
}

const DAEMON_MANIFEST_FILENAME: &str = "agent-daemon.json";
#[cfg(unix)]
const DAEMON_SOCKET_FILENAME: &str = "agent-daemon.sock";
const DAEMON_STARTUP_ERROR_FILENAME: &str = "daemon-startup-error.json";

fn read_daemon_startup_error(data_dir: &std::path::Path) -> Option<String> {
    let raw = fs::read_to_string(data_dir.join(DAEMON_STARTUP_ERROR_FILENAME)).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let msg = parsed.get("message")?.as_str()?.trim();
    if msg.is_empty() {
        None
    } else {
        Some(msg.to_owned())
    }
}

const DAEMON_PROTOCOL_VERSION: u64 = 1;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonManifestFile {
    pid: u32,
    #[cfg_attr(not(unix), allow(dead_code))]
    socket_path: String,
    #[cfg_attr(unix, allow(dead_code))]
    #[serde(default)]
    port: Option<u16>,
    token: String,
    runtime_hash: String,
    #[serde(default)]
    protocol_version: u64,
}

fn read_daemon_manifest(data_dir: &std::path::Path) -> Option<DaemonManifestFile> {
    let raw = fs::read_to_string(data_dir.join(DAEMON_MANIFEST_FILENAME)).ok()?;
    serde_json::from_str(&raw).ok()
}

fn daemon_host_info_value(app: &AppHandle) -> Option<Value> {
    app.try_state::<crate::ota::HotUiAssetState>()
        .and_then(|ota| serde_json::to_value(ota.host_runtime_info()).ok())
}

#[cfg(unix)]
fn is_unix_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        // SAFETY: kill with signal 0 only checks process existence and permissions.
        let res = unsafe { libc::kill(pid as libc::pid_t, 0) };
        if res == 0 {
            return true;
        }
        matches!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(code) if code == libc::EPERM
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
}

#[cfg(unix)]
fn send_unix_sigterm(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(target_os = "macos")]
    {
        // SAFETY: sending SIGTERM to our own daemon PID.
        unsafe {
            libc::kill(pid as libc::pid_t, libc::SIGTERM);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

#[cfg(unix)]
fn wait_or_terminate_daemon_pid(pid: u32, graceful_wait: Duration) {
    let deadline = Instant::now() + graceful_wait;
    while Instant::now() < deadline {
        if !is_unix_pid_alive(pid) {
            return;
        }
        thread::sleep(Duration::from_millis(30));
    }
    if is_unix_pid_alive(pid) {
        send_unix_sigterm(pid);
        let term_deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < term_deadline {
            if !is_unix_pid_alive(pid) {
                return;
            }
            thread::sleep(Duration::from_millis(30));
        }
    }
}

#[cfg(unix)]
fn resolve_daemon_socket_path(data_dir: &std::path::Path) -> Result<PathBuf, String> {
    let direct = data_dir.join(DAEMON_SOCKET_FILENAME);
    // macOS `sockaddr_un.sun_path` is limited to 104 bytes; stay well below that cap.
    if direct.as_os_str().len() <= 96 {
        return Ok(direct);
    }
    let mut hasher = Sha256::new();
    hasher.update(data_dir.to_string_lossy().as_bytes());
    let digest = hasher.finalize();
    let short_hash: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    let sock_dir = std::env::temp_dir().join(format!("keyline-sock-{short_hash}"));
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    builder.mode(0o700);
    builder.create(&sock_dir).map_err(|_| start_error())?;
    Ok(sock_dir.join("d.sock"))
}

#[cfg(unix)]
fn connect_and_handshake_daemon_with_host_info(
    socket_path: &str,
    token: &str,
    client_role: &str,
    host_info: Option<Value>,
) -> Result<BufReader<UnixStream>, String> {
    let mut stream = UnixStream::connect(socket_path).map_err(|e| e.to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let mut hello = json!({
        "type": "hello",
        "token": token,
        "clientRole": client_role,
    });
    if let Some(info) = host_info {
        hello["hostInfo"] = info;
    }
    let mut line = serde_json::to_vec(&hello).map_err(|_| protocol_error())?;
    line.push(b'\n');
    stream.write_all(&line).map_err(|e| e.to_string())?;
    let _ = stream.flush();

    // The host may receive an RPC immediately after welcome. Keep any buffered
    // bytes for the worker reader.
    let mut reader = BufReader::new(stream);
    let mut response_line = String::new();
    let bytes = reader.read_line(&mut response_line).map_err(|e| e.to_string())?;
    if bytes == 0 {
        return Err("Daemon closed socket during handshake.".into());
    }
    let welcome: Value = serde_json::from_str(&response_line).map_err(|_| protocol_error())?;
    if welcome.get("type").and_then(Value::as_str) != Some("welcome") {
        return Err("Daemon handshake rejected.".into());
    }
    let _ = reader.get_ref().set_read_timeout(None);
    let _ = reader.get_ref().set_write_timeout(None);
    Ok(reader)
}

#[cfg(unix)]
fn connect_and_handshake_daemon(
    socket_path: &str,
    token: &str,
    client_role: &str,
) -> Result<BufReader<UnixStream>, String> {
    connect_and_handshake_daemon_with_host_info(socket_path, token, client_role, None)
}

#[cfg(unix)]
fn shutdown_mismatched_daemon(manifest: &DaemonManifestFile) {
    if let Ok(mut reader) =
        connect_and_handshake_daemon(&manifest.socket_path, &manifest.token, "control")
    {
        let stream = reader.get_mut();
        let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
        let req = json!({
            "id": 1,
            "method": "daemon_shutdown",
            "args": {
                "preserveAsyncCommands": true,
                "reason": "runtime_hash_mismatch",
            }
        });
        if let Ok(mut buf) = serde_json::to_vec(&req) {
            buf.push(b'\n');
            let _ = stream.write_all(&buf);
            let _ = stream.flush();
        }
        let _ = stream.shutdown(Shutdown::Both);
    }
    wait_or_terminate_daemon_pid(manifest.pid, Duration::from_secs(3));
}

#[cfg(unix)]
impl Worker {
    fn start(
        app: &AppHandle,
        launch_ctx: Option<&crate::session_lifecycle::WorkerLaunchContext>,
    ) -> Result<Self, String> {
        let data_dir = data_directory(app)?;
        let mut directory = fs::DirBuilder::new();
        directory.recursive(true);
        directory.mode(0o700);
        directory.create(&data_dir).map_err(|_| start_error())?;
        let data_dir = data_dir.canonicalize().map_err(|_| start_error())?;

        let staged = crate::updater::stage_content_addressed_runtime(app).map_err(|err| {
            eprintln!("[keyline-agent] Failed to stage runtime: {err}");
            start_error().to_owned()
        })?;

        let host_info = daemon_host_info_value(app);

        // 1. Try attaching to an already-running compatible daemon (enables 0-interruption UI hot-swaps).
        if let Some(manifest) = read_daemon_manifest(&data_dir) {
            if manifest.protocol_version == DAEMON_PROTOCOL_VERSION && is_unix_pid_alive(manifest.pid)
            {
                if manifest.runtime_hash == staged.runtime_hash {
                    if let Ok(reader) = connect_and_handshake_daemon_with_host_info(
                        &manifest.socket_path,
                        &manifest.token,
                        "host",
                        host_info.clone(),
                    ) {
                        return Self::from_unix_stream(app, manifest.pid, reader);
                    }
                } else {
                    shutdown_mismatched_daemon(&manifest);
                }
            }
        }

        // 2. Spawn a fresh detached daemon running from the content-addressed runtime snapshot.
        let _ = fs::remove_file(data_dir.join(DAEMON_STARTUP_ERROR_FILENAME));
        let socket_path = resolve_daemon_socket_path(&data_dir)?;
        let mut command = Command::new(&staged.node_path);
        command
            .arg("--max-old-space-size=512")
            .arg(&staged.runner_path)
            .arg("--daemon")
            .arg("--data-dir")
            .arg(&data_dir)
            .arg("--socket")
            .arg(&socket_path)
            .arg("--runtime-hash")
            .arg(&staged.runtime_hash)
            .env("KEYLINE_INSTANCE_ID", &app.config().identifier)
            .env("KEYLINE_LOCALE", if crate::i18n::is_en() { "en-US" } else { "zh-CN" })
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .process_group(0);

        let stderr_cfg = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(data_dir.join("daemon.log"))
            .map(Stdio::from)
            .unwrap_or_else(|_| Stdio::null());
        command.stderr(stderr_cfg);

        if let Some(ctx) = launch_ctx {
            command
                .arg("--launch-session-id")
                .arg(&ctx.launch_session_id);
            if let Some(reason) = ctx.abnormal_exit_reason {
                command.arg("--abnormal-exit-reason").arg(reason);
            }
            if let Some(prev_id) = ctx.previous_session_id.as_deref() {
                command.arg("--previous-session-id").arg(prev_id);
            }
            if let Some(prev_started_at) = ctx.previous_started_at {
                command
                    .arg("--previous-session-started-at")
                    .arg(prev_started_at.to_string());
            }
        }

        let mut child = command.spawn().map_err(|_| start_error())?;
        let spawned_pid = child.id();

        let deadline = Instant::now() + Duration::from_secs(8);
        let mut connected = None;
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                if let Some(detail) = read_daemon_startup_error(&data_dir) {
                    return Err(detail);
                }
                return Err(start_error().into());
            }
            if let Some(manifest) = read_daemon_manifest(&data_dir) {
                if manifest.pid == spawned_pid
                    && manifest.protocol_version == DAEMON_PROTOCOL_VERSION
                {
                    if let Ok(reader) = connect_and_handshake_daemon_with_host_info(
                        &manifest.socket_path,
                        &manifest.token,
                        "host",
                        host_info.clone(),
                    ) {
                        connected = Some(reader);
                        break;
                    }
                }
            }
            thread::sleep(Duration::from_millis(30));
        }

        let Some(reader) = connected else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(start_error().into());
        };

        // Reap the child cleanly if it exits while this host process is still running,
        // without tying the daemon's lifetime to host UI exit.
        let _ = thread::Builder::new()
            .name("keyline-daemon-reaper".into())
            .spawn(move || {
                let _ = child.wait();
            });

        Self::from_unix_stream(app, spawned_pid, reader)
    }

    fn from_unix_stream(
        app: &AppHandle,
        daemon_pid: u32,
        mut reader_buf: BufReader<UnixStream>,
    ) -> Result<Self, String> {
        let stream = reader_buf.get_ref();
        let mut write_stream = stream.try_clone().map_err(|_| start_error())?;
        let shutdown_handle = stream.try_clone().map_err(|_| start_error())?;
        let (input, frames) = bounded::<Vec<u8>>(RPC_WRITE_QUEUE_CAPACITY);
        let (stop, stopped) = bounded::<()>(1);
        let worker = Self {
            daemon_pid,
            socket_shutdown: Some(shutdown_handle),
            client: Arc::new(Client {
                app: app.clone(),
                input,
                stop,
                pending: Mutex::default(),
                live: AtomicBool::new(true),
                stopped_runs: Mutex::default(),
                tool_count: AtomicUsize::new(0),
            }),
        };

        let writer = worker.client.clone();
        thread::Builder::new()
            .name("keyline-agent-write".into())
            .spawn(move || {
                loop {
                    select_biased! {
                        recv(stopped) -> _ => break,
                        recv(frames) -> frame => {
                            let Ok(frame) = frame else { break };
                            if !writer.is_live() || write_stream.write_all(&frame).is_err() {
                                break;
                            }
                        }
                    }
                }
                let _ = write_stream.shutdown(Shutdown::Both);
                writer.disconnect(true);
            })
            .map_err(|_| start_error())?;

        let reader = worker.client.clone();
        thread::Builder::new()
            .name("keyline-agent-read".into())
            .spawn(move || {
                while reader.is_live() {
                    let mut line = Vec::new();
                    let valid_size = reader_buf
                        .by_ref()
                        .take((MAX_RPC_LINE + 1) as u64)
                        .read_until(b'\n', &mut line)
                        .is_ok_and(|size| (1..=MAX_RPC_LINE).contains(&size));
                    if !valid_size || line.last() != Some(&b'\n') {
                        break;
                    }
                    let Ok(frame) = serde_json::from_slice::<Value>(&line) else {
                        break;
                    };
                    if !reader.receive(frame) {
                        break;
                    }
                }
                reader.disconnect(true);
            })
            .map_err(|_| start_error())?;

        Ok(worker)
    }
}

#[cfg(unix)]
impl Drop for Worker {
    fn drop(&mut self) {
        self.client.disconnect(false);
        if let Some(stream) = self.socket_shutdown.take() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

#[cfg(not(unix))]
fn is_windows_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            let mut code: u32 = 0;
            let ok = GetExitCodeProcess(handle, &mut code) != 0;
            CloseHandle(handle);
            ok && code == STILL_ACTIVE as u32
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

#[cfg(not(unix))]
fn wait_or_terminate_daemon_pid(pid: u32, graceful_wait: Duration) {
    let deadline = Instant::now() + graceful_wait;
    while Instant::now() < deadline {
        if !is_windows_pid_alive(pid) {
            return;
        }
        thread::sleep(Duration::from_millis(30));
    }
    #[cfg(target_os = "windows")]
    if is_windows_pid_alive(pid) {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, TerminateProcess, PROCESS_TERMINATE,
        };
        unsafe {
            let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
            if !handle.is_null() {
                let _ = TerminateProcess(handle, 1);
                CloseHandle(handle);
            }
        }
    }
}

#[cfg(not(unix))]
fn connect_and_handshake_daemon_tcp(
    port: u16,
    token: &str,
    client_role: &str,
    host_info: Option<Value>,
) -> Result<BufReader<TcpStream>, String> {
    let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
    let mut stream =
        TcpStream::connect_timeout(&addr.into(), Duration::from_secs(2)).map_err(|e| e.to_string())?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let mut hello = json!({
        "type": "hello",
        "token": token,
        "clientRole": client_role,
    });
    if let Some(info) = host_info {
        hello["hostInfo"] = info;
    }
    let mut line = serde_json::to_vec(&hello).map_err(|_| protocol_error())?;
    line.push(b'\n');
    stream.write_all(&line).map_err(|e| e.to_string())?;
    let _ = stream.flush();

    let mut reader = BufReader::new(stream);
    let mut response_line = String::new();
    let bytes = reader.read_line(&mut response_line).map_err(|e| e.to_string())?;
    if bytes == 0 {
        return Err("Daemon closed loopback connection during handshake.".into());
    }
    let welcome: Value = serde_json::from_str(&response_line).map_err(|_| protocol_error())?;
    if welcome.get("type").and_then(Value::as_str) != Some("welcome") {
        return Err("Daemon handshake rejected.".into());
    }
    let _ = reader.get_ref().set_read_timeout(None);
    let _ = reader.get_ref().set_write_timeout(None);
    Ok(reader)
}

#[cfg(not(unix))]
fn shutdown_mismatched_daemon_tcp(manifest: &DaemonManifestFile) {
    if let Some(port) = manifest.port {
        if let Ok(mut reader) = connect_and_handshake_daemon_tcp(port, &manifest.token, "control", None) {
            let stream = reader.get_mut();
            let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
            let req = json!({
                "id": 1,
                "method": "daemon_shutdown",
                "args": {
                    "preserveAsyncCommands": true,
                    "reason": "runtime_hash_mismatch",
                }
            });
            if let Ok(mut buf) = serde_json::to_vec(&req) {
                buf.push(b'\n');
                let _ = stream.write_all(&buf);
                let _ = stream.flush();
            }
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
    wait_or_terminate_daemon_pid(manifest.pid, Duration::from_secs(3));
}

#[cfg(not(unix))]
impl Worker {
    fn start(
        app: &AppHandle,
        launch_ctx: Option<&crate::session_lifecycle::WorkerLaunchContext>,
    ) -> Result<Self, String> {
        let data_dir = data_directory(app)?;
        let mut directory = fs::DirBuilder::new();
        directory.recursive(true);
        directory.create(&data_dir).map_err(|_| start_error())?;
        let data_dir = data_dir.canonicalize().map_err(|_| start_error())?;
        #[cfg(windows)]
        let data_dir = dunce::simplified(&data_dir).to_path_buf();

        let staged = crate::updater::stage_content_addressed_runtime(app).map_err(|err| {
            eprintln!("[keyline-agent] Failed to stage runtime: {err}");
            start_error().to_owned()
        })?;
        let host_info = daemon_host_info_value(app);

        // 1. Try attaching to an already-running compatible loopback daemon (enables 0-interruption UI hot-swaps on Windows).
        if let Some(manifest) = read_daemon_manifest(&data_dir) {
            if manifest.protocol_version == DAEMON_PROTOCOL_VERSION
                && is_windows_pid_alive(manifest.pid)
            {
                if manifest.runtime_hash == staged.runtime_hash {
                    if let Some(port) = manifest.port {
                        if let Ok(reader) = connect_and_handshake_daemon_tcp(
                            port,
                            &manifest.token,
                            "host",
                            host_info.clone(),
                        ) {
                            return Self::from_tcp_stream(app, manifest.pid, reader);
                        }
                    }
                } else {
                    shutdown_mismatched_daemon_tcp(&manifest);
                }
            }
        }

        // 2. Spawn a detached Windows loopback daemon from the content-addressed runtime snapshot.
        let _ = fs::remove_file(data_dir.join(DAEMON_STARTUP_ERROR_FILENAME));
        let mut command = Command::new(&staged.node_path);
        command
            .arg("--max-old-space-size=512")
            .arg(&staged.runner_path)
            .arg("--daemon")
            .arg("--data-dir")
            .arg(&data_dir)
            .arg("--socket")
            .arg("tcp")
            .arg("--runtime-hash")
            .arg(&staged.runtime_hash)
            .env("KEYLINE_INSTANCE_ID", &app.config().identifier)
            .env("KEYLINE_LOCALE", if crate::i18n::is_en() { "en-US" } else { "zh-CN" })
            .stdin(Stdio::null())
            .stdout(Stdio::null());

        let stderr_cfg = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(data_dir.join("daemon.log"))
            .map(Stdio::from)
            .unwrap_or_else(|_| Stdio::null());
        command.stderr(stderr_cfg);

        if let Some(ctx) = launch_ctx {
            command
                .arg("--launch-session-id")
                .arg(&ctx.launch_session_id);
            if let Some(reason) = ctx.abnormal_exit_reason {
                command.arg("--abnormal-exit-reason").arg(reason);
            }
            if let Some(prev_id) = ctx.previous_session_id.as_deref() {
                command.arg("--previous-session-id").arg(prev_id);
            }
            if let Some(prev_started_at) = ctx.previous_started_at {
                command
                    .arg("--previous-session-started-at")
                    .arg(prev_started_at.to_string());
            }
        }
        #[cfg(target_os = "windows")]
        {
            // CREATE_NO_WINDOW (0x08000000) | CREATE_NEW_PROCESS_GROUP (0x00000200)
            command.creation_flags(0x08000000 | 0x00000200);
        }

        let mut child = command.spawn().map_err(|_| start_error())?;
        let spawned_pid = child.id();

        let deadline = Instant::now() + Duration::from_secs(12);
        let mut connected = None;
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                if let Some(detail) = read_daemon_startup_error(&data_dir) {
                    return Err(detail);
                }
                return Err(start_error().into());
            }
            if let Some(manifest) = read_daemon_manifest(&data_dir) {
                if manifest.pid == spawned_pid
                    && manifest.protocol_version == DAEMON_PROTOCOL_VERSION
                {
                    if let Some(port) = manifest.port {
                        if let Ok(reader) = connect_and_handshake_daemon_tcp(
                            port,
                            &manifest.token,
                            "host",
                            host_info.clone(),
                        ) {
                            connected = Some(reader);
                            break;
                        }
                    }
                }
            }
            thread::sleep(Duration::from_millis(40));
        }

        let Some(reader) = connected else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(start_error().into());
        };

        let _ = thread::Builder::new()
            .name("keyline-daemon-reaper".into())
            .spawn(move || {
                let _ = child.wait();
            });

        Self::from_tcp_stream(app, spawned_pid, reader)
    }

    fn from_tcp_stream(
        app: &AppHandle,
        daemon_pid: u32,
        mut reader_buf: BufReader<TcpStream>,
    ) -> Result<Self, String> {
        let stream = reader_buf.get_ref();
        let mut write_stream = stream.try_clone().map_err(|_| start_error())?;
        let shutdown_handle = stream.try_clone().map_err(|_| start_error())?;
        let (input, frames) = bounded::<Vec<u8>>(RPC_WRITE_QUEUE_CAPACITY);
        let (stop, stopped) = bounded::<()>(1);
        let worker = Self {
            daemon_pid,
            socket_shutdown: Some(shutdown_handle),
            client: Arc::new(Client {
                app: app.clone(),
                input,
                stop,
                pending: Mutex::default(),
                live: AtomicBool::new(true),
                stopped_runs: Mutex::default(),
                tool_count: AtomicUsize::new(0),
            }),
        };

        let writer = worker.client.clone();
        thread::Builder::new()
            .name("keyline-agent-write".into())
            .spawn(move || {
                loop {
                    select_biased! {
                        recv(stopped) -> _ => break,
                        recv(frames) -> frame => {
                            let Ok(frame) = frame else { break };
                            if !writer.is_live() || write_stream.write_all(&frame).is_err() {
                                break;
                            }
                        }
                    }
                }
                let _ = write_stream.shutdown(Shutdown::Both);
                writer.disconnect(true);
            })
            .map_err(|_| start_error())?;

        let reader = worker.client.clone();
        thread::Builder::new()
            .name("keyline-agent-read".into())
            .spawn(move || {
                while reader.is_live() {
                    let mut line = Vec::new();
                    let valid_size = reader_buf
                        .by_ref()
                        .take((MAX_RPC_LINE + 1) as u64)
                        .read_until(b'\n', &mut line)
                        .is_ok_and(|size| (1..=MAX_RPC_LINE).contains(&size));
                    if !valid_size || line.last() != Some(&b'\n') {
                        break;
                    }
                    let Ok(frame) = serde_json::from_slice::<Value>(&line) else {
                        break;
                    };
                    if !reader.receive(frame) {
                        break;
                    }
                }
                reader.disconnect(true);
            })
            .map_err(|_| start_error())?;

        Ok(worker)
    }
}

#[cfg(not(unix))]
impl Drop for Worker {
    fn drop(&mut self) {
        self.client.disconnect(false);
        if let Some(stream) = self.socket_shutdown.take() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

fn enqueue_rpc_frame(
    input: &Sender<Vec<u8>>,
    line: Vec<u8>,
    timeout: Duration,
) -> Result<(), String> {
    input.send_timeout(line, timeout).map_err(|error| match error {
        SendTimeoutError::Timeout(_) => crate::i18n::tr(
            "Agent 正在处理其他操作，请稍后再试。",
            "Agent is busy with another operation. Please try again shortly.",
        )
        .into(),
        SendTimeoutError::Disconnected(_) => worker_error().into(),
    })
}

impl Client {
    fn is_live(&self) -> bool {
        self.live.load(Ordering::Acquire)
    }

    fn write(&self, value: Value) -> Result<(), String> {
        let mut line = serde_json::to_vec(&value).map_err(|_| protocol_error())?;
        if line.len() >= MAX_RPC_LINE {
            return Err(crate::i18n::tr(
                "Agent 请求内容过大。",
                "Agent request payload is too large.",
            )
            .into());
        }
        line.push(b'\n');
        enqueue_rpc_frame(&self.input, line, RPC_WRITE_ENQUEUE_TIMEOUT)
    }

    fn disconnect(&self, notify: bool) {
        let effect_gate = self.stopped_runs.lock().unwrap_or_else(|e| e.into_inner());
        if !self.live.swap(false, Ordering::AcqRel) {
            return;
        }
        drop(effect_gate);
        let _ = self.stop.try_send(());
        let worker_err = worker_error();
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        for (_, reply) in pending.drain() {
            let _ = reply.try_send(Err(worker_err.into()));
        }
        drop(pending);
        if notify {
            let _ = self
                .app
                .emit_to("launcher", "agent-runtime-error", worker_err);
            let _ = self.app.emit_to(
                crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL,
                "agent-runtime-error",
                worker_err,
            );
            let _ = self.app.emit_to(
                crate::launcher::DESKTOP_PET_WINDOW_LABEL,
                "agent-runtime-error",
                worker_err,
            );
            let _ = self.app.emit_to(
                crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL,
                "agent-runtime-error",
                worker_err,
            );
        }
    }

    fn receive(self: &Arc<Self>, mut frame: Value) -> bool {
        if let Some(id) = frame.get("id").and_then(Value::as_u64) {
            let reply = self
                .pending
                .lock()
                .ok()
                .and_then(|mut pending| pending.remove(&id));
            if let Some(reply) = reply {
                let result = match frame.get("ok").and_then(Value::as_bool) {
                    Some(true) => Ok(frame["result"].take()),
                    Some(false) => Err(frame["error"].as_str().unwrap_or(protocol_error()).into()),
                    None => return false,
                };
                let _ = reply.try_send(result);
            }
            return true;
        }
        if let Some(event_name) = frame.get("event").and_then(Value::as_str).map(str::to_owned) {
            if frame.get("route").is_some_and(Value::is_object) {
                let route = frame["route"].take();
                let payload = frame["payload"].take();
                let visible_only = route
                    .get("visibleOnly")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if let Some(targets) = route.get("targets").and_then(Value::as_array) {
                    let is_visible = |label: &str| {
                        self.app
                            .get_webview_window(label)
                            .is_some_and(|win| win.is_visible().unwrap_or(false))
                    };
                    for target in targets.iter().filter_map(Value::as_str) {
                        if target == "*" {
                            for label in self.app.webview_windows().keys() {
                                if !visible_only || is_visible(label) {
                                    let _ = self.app.emit_to(label.as_str(), &event_name, payload.clone());
                                }
                            }
                        } else if target == "pinned-tool-*" {
                            for label in self.app.webview_windows().keys() {
                                if crate::launcher::pinned::is_pinned_label(label)
                                    && (!visible_only || is_visible(label))
                                {
                                    let _ = self.app.emit_to(label.as_str(), &event_name, payload.clone());
                                }
                            }
                        } else if !visible_only || is_visible(target) {
                            let _ = self.app.emit_to(target, &event_name, payload.clone());
                        }
                    }
                    return true;
                }
            }
        }
        if frame.get("event").and_then(Value::as_str) == Some("agent-delta") {
            let payload = frame["payload"].take();
            for label in [crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL, "launcher"] {
                if self
                    .app
                    .get_webview_window(label)
                    .is_some_and(|win| win.is_visible().unwrap_or(false))
                {
                    let _ = self.app.emit_to(label, "agent-delta", payload.clone());
                }
            }
            return true;
        }
        if frame.get("event").and_then(Value::as_str) == Some("agent-event") {
            let payload = frame["payload"].take();
            let has_running = payload
                .get("runs")
                .and_then(Value::as_array)
                .is_some_and(|runs| {
                    runs.iter()
                        .any(|run| run.get("status").and_then(Value::as_str) == Some("running"))
                })
                || payload
                    .get("tasks")
                    .and_then(Value::as_array)
                    .is_some_and(|tasks| {
                        tasks
                            .iter()
                            .any(|task| task.get("status").and_then(Value::as_str) == Some("running"))
                    });
            let is_visible = |label: &str| {
                self.app
                    .get_webview_window(label)
                    .is_some_and(|win| win.is_visible().unwrap_or(false))
            };
            if is_visible("launcher") {
                let _ = self.app.emit_to("launcher", "agent-event", payload.clone());
            }
            if is_visible(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL) || !has_running {
                let _ = self.app.emit_to(
                    crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL,
                    "agent-event",
                    payload.clone(),
                );
            }
            if is_visible(crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL) || !has_running {
                let _ = self.app.emit_to(
                    crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL,
                    "agent-event",
                    payload.clone(),
                );
            }
            if is_visible(crate::launcher::DESKTOP_PET_WINDOW_LABEL) || !has_running {
                let _ = self.app.emit_to(
                    crate::launcher::DESKTOP_PET_WINDOW_LABEL,
                    "agent-event",
                    payload,
                );
            }
            return true;
        }
        if frame.get("event").and_then(Value::as_str) == Some("quick-stream") {
            let payload = frame["payload"].take();
            for label in ["context", "launcher", crate::launcher::SCREENSHOT_WINDOW_LABEL] {
                if self
                    .app
                    .get_webview_window(label)
                    .is_some_and(|win| win.is_visible().unwrap_or(false))
                {
                    let _ = self.app.emit_to(label, "quick-stream", payload.clone());
                }
            }
            return true;
        }
        if frame.get("event").and_then(Value::as_str) == Some("browser-state") {
            let payload = frame["payload"].take();
            if self
                .app
                .get_webview_window(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL)
                .is_some_and(|win| win.is_visible().unwrap_or(false))
            {
                let _ = self.app.emit_to(
                    crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL,
                    "browser-state",
                    payload,
                );
            }
            return true;
        }
        if frame.get("event").and_then(Value::as_str) == Some("connector-status-changed") {
            let _ = self.app.emit_to(
                crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL,
                "connector-status-changed",
                frame["payload"].take(),
            );
            return true;
        }
        if frame.get("event").and_then(Value::as_str) == Some("a2ui-session-update") {
            let payload = frame["payload"].take();
            let _ = self.app.emit_to(
                crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL,
                "a2ui-session-update",
                payload.clone(),
            );
            let _ = self.app.emit_to("launcher", "a2ui-session-update", payload.clone());
            for label in self.app.webview_windows().keys() {
                if crate::launcher::pinned::is_pinned_label(label) {
                    let _ = self
                        .app
                        .emit_to(label.as_str(), "a2ui-session-update", payload.clone());
                }
            }
            return true;
        }
        // Remote progress belongs to the selected computer, never to the
        // local launcher, task list, or the normal agent-delta stream.
        if frame.get("event").and_then(Value::as_str) == Some("cloud-remote-event") {
            let _ = self.app.emit_to(
                crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL,
                "cloud-remote-event",
                frame["payload"].take(),
            );
            return true;
        }
        let update_event_name: Option<&'static str> = match frame.get("event").and_then(Value::as_str)
        {
            Some("agent-update-state") => Some("agent-update-state"),
            Some("agent-update-resumed") => Some("agent-update-resumed"),
            Some("cloud-state-update") => Some("cloud-state-update"),
            Some("plugin-event") => Some("plugin-event"),
            Some("plugin-capabilities-changed") => Some("plugin-capabilities-changed"),
            Some("learning-receipt") => Some("learning-receipt"),
            _ => None,
        };
        if let Some(event_name) = update_event_name {
            let payload = frame["payload"].take();
            let _ = self.app.emit_to(
                crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL,
                event_name,
                payload.clone(),
            );
            if event_name == "plugin-event" {
                let _ = self.app.emit_to(
                    crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL,
                    event_name,
                    payload.clone(),
                );
            }
            if settings_receives_plugin_event(event_name) {
                let _ = self.app.emit_to("settings", event_name, payload.clone());
            }
            let _ = self.app.emit_to("launcher", event_name, payload);
            return true;
        }
        let Some(host_call) = frame.get("hostCall").cloned() else {
            return false;
        };
        if !(host_call.is_number() || host_call.as_str().is_some_and(|id| id.len() <= 128)) {
            return false;
        }
        let method = frame["method"].as_str().unwrap_or_default().to_owned();
        self.handle_host_call(host_call, method, frame["args"].take());
        true
    }

    fn handle_host_call(self: &Arc<Self>, id: Value, method: String, args: Value) {
        if matches!(
            method.as_str(),
            "connector.secret_get"
                | "connector.secret_set"
                | "connector.secret_delete"
                | "connector.ai_connection"
                | "connector.notify"
                | "tool.secret_get"
                | "tool.secret_set"
                | "tool.secret_has"
                | "tool.secret_keys"
                | "tool.secret_delete"
                | "tool.secret_purge"
        ) {
            let client = self.clone();
            let backup_id = id.clone();
            if thread::Builder::new()
                .name("keyline-connector-host".into())
                .spawn(move || {
                    let result: Reply = match method.as_str() {
                        "connector.secret_get" => {
                            let key = args.get("key").and_then(Value::as_str).unwrap_or_default();
                            credentials::connector_secret_get(&client.app, key)
                                .map(|value| json!({ "value": value }))
                        }
                        "connector.secret_set" => {
                            let key = args.get("key").and_then(Value::as_str).unwrap_or_default();
                            let value = args.get("value").and_then(Value::as_str).unwrap_or_default();
                            credentials::connector_secret_set(&client.app, key, value)
                                .map(|()| json!({ "ok": true }))
                        }
                        "connector.secret_delete" => {
                            let key = args.get("key").and_then(Value::as_str).unwrap_or_default();
                            credentials::connector_secret_delete(&client.app, key)
                                .map(|()| json!({ "ok": true }))
                        }
                        "tool.secret_get" => {
                            let slug = args.get("slug").and_then(Value::as_str).unwrap_or_default();
                            let project_scope = args.get("projectScope").and_then(Value::as_str);
                            let key = args.get("key").and_then(Value::as_str).unwrap_or_default();
                            credentials::tool_secret_get(&client.app, slug, project_scope, key)
                                .map(|value| json!({ "value": value }))
                        }
                        "tool.secret_set" => {
                            let slug = args.get("slug").and_then(Value::as_str).unwrap_or_default();
                            let project_scope = args.get("projectScope").and_then(Value::as_str);
                            let key = args.get("key").and_then(Value::as_str).unwrap_or_default();
                            let value = args.get("value").and_then(Value::as_str).unwrap_or_default();
                            credentials::tool_secret_set(
                                &client.app,
                                slug,
                                project_scope,
                                key,
                                value,
                            )
                            .map(|()| json!({ "ok": true }))
                        }
                        "tool.secret_has" => {
                            let slug = args.get("slug").and_then(Value::as_str).unwrap_or_default();
                            let project_scope = args.get("projectScope").and_then(Value::as_str);
                            let key = args.get("key").and_then(Value::as_str).unwrap_or_default();
                            credentials::tool_secret_has(&client.app, slug, project_scope, key)
                                .map(|exists| json!({ "exists": exists }))
                        }
                        "tool.secret_keys" => {
                            let slug = args.get("slug").and_then(Value::as_str).unwrap_or_default();
                            let project_scope = args.get("projectScope").and_then(Value::as_str);
                            credentials::tool_secret_keys(&client.app, slug, project_scope)
                                .map(|keys| json!({ "keys": keys }))
                        }
                        "tool.secret_delete" => {
                            let slug = args.get("slug").and_then(Value::as_str).unwrap_or_default();
                            let project_scope = args.get("projectScope").and_then(Value::as_str);
                            let key = args.get("key").and_then(Value::as_str).unwrap_or_default();
                            credentials::tool_secret_delete(&client.app, slug, project_scope, key)
                                .map(|deleted| json!({ "deleted": deleted }))
                        }
                        "tool.secret_purge" => {
                            let slug = args.get("slug").and_then(Value::as_str).unwrap_or_default();
                            let project_scope = args.get("projectScope").and_then(Value::as_str);
                            credentials::tool_secret_purge(&client.app, slug, project_scope)
                                .map(|removed| json!({ "removed": removed }))
                        }
                        "ephemeral.secret_purge" => {
                            let handle_id = args.get("handleId").and_then(Value::as_str);
                            let run_id = args.get("runId").and_then(Value::as_str);
                            let task_id = args.get("taskId").and_then(Value::as_str);
                            let root_task_id = args.get("rootTaskId").and_then(Value::as_str);
                            let removed = credentials::ephemeral_secret_purge(
                                handle_id,
                                run_id,
                                task_id,
                                root_task_id,
                            );
                            Ok(json!({ "removed": removed }))
                        }
                        "connector.ai_connection" => Ok(Value::Null),
                        "connector.notify" => {
                            let _ = client
                                .app
                                .emit_to("launcher", "agent-connector-event", args.clone());
                            let _ = client.app.emit_to(
                                crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL,
                                "agent-connector-event",
                                args.clone(),
                            );
                            let urgency = args
                                .get("urgency")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            if matches!(urgency, "P0" | "P1") {
                                let title = args
                                    .get("title")
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.trim().is_empty())
                                    .unwrap_or_else(|| {
                                        crate::i18n::tr(
                                            "收到外部紧急提醒",
                                            "Urgent External Alert",
                                        )
                                    });
                                let body = args
                                    .get("summary")
                                    .or_else(|| args.get("body"))
                                    .or_else(|| args.get("text"))
                                    .and_then(Value::as_str)
                                    .unwrap_or_else(|| {
                                        crate::i18n::tr("点击查看详情", "Click to view details")
                                    });
                                let nid = args
                                    .get("eventId")
                                    .or_else(|| args.get("id"))
                                    .and_then(Value::as_str)
                                    .map(|id| format!("connector:{id}"))
                                    .unwrap_or_else(|| format!("connector:{}", uuid::Uuid::new_v4()));
                                let target = args
                                    .get("channelId")
                                    .and_then(Value::as_str)
                                    .map(|cid| json!({ "section": "chat", "channelId": cid }))
                                    .unwrap_or_else(|| json!({ "section": "inbox" }));
                                crate::launcher::deliver_system_notification(
                                    &client.app,
                                    &nid,
                                    title,
                                    Some(crate::i18n::tr(
                                        "外部消息提醒",
                                        "External Message Alert",
                                    )),
                                    body,
                                    Some(target),
                                    false,
                                );
                            }
                            Ok(json!({ "ok": true }))
                        }
                        _ => Err(crate::i18n::tr(
                            "未知连接器宿主操作。",
                            "Unknown connector host operation.",
                        )
                        .into()),
                    };
                    client.finish_host_call(id, result);
                })
                .is_err()
            {
                self.finish_host_call(
                    backup_id,
                    Err(crate::i18n::tr(
                        "无法执行连接器宿主操作。",
                        "Unable to execute connector host operation.",
                    )
                    .into()),
                );
            }
            return;
        }
        if matches!(
            method.as_str(),
            "browser_tab_create"
                | "browser_tab_navigate"
                | "browser_tab_eval"
                | "browser_tab_screenshot"
                | "browser_tab_close"
                | "browser_tab_close_all"
                | "browser_tab_list"
                | "browser_reveal_tab"
        ) {
            let client = self.clone();
            let backup_id = id.clone();
            if thread::Builder::new()
                .name("keyline-browser-host".into())
                .spawn(move || {
                    let result: Reply = match method.as_str() {
                        "browser_tab_create" => {
                            let tab_id = args
                                .get("tabId")
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            let url = args
                                .get("url")
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            let wait_for_settle = args
                                .get("waitForSettle")
                                .and_then(Value::as_bool)
                                .unwrap_or(true);
                            let profile_id = args
                                .get("profileId")
                                .and_then(Value::as_str);
                            crate::browser::tab_create(
                                &client.app,
                                tab_id,
                                url,
                                wait_for_settle,
                                profile_id,
                                args.get("preview").and_then(Value::as_bool).unwrap_or(false),
                            )
                        }
                        "browser_tab_navigate" => {
                            let tab_id = args
                                .get("tabId")
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            let action = args
                                .get("action")
                                .and_then(Value::as_str)
                                .unwrap_or("reload");
                            let url = args.get("url").and_then(Value::as_str);
                            let wait_for_settle = args
                                .get("waitForSettle")
                                .and_then(Value::as_bool)
                                .unwrap_or(true);
                            crate::browser::tab_navigate(
                                &client.app,
                                tab_id,
                                action,
                                url,
                                wait_for_settle,
                            )
                        }
                        "browser_tab_eval" => {
                            let tab_id = args
                                .get("tabId")
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            let script = args
                                .get("script")
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            crate::browser::tab_eval(&client.app, tab_id, script)
                        }
                        "browser_tab_screenshot" => {
                            let tab_id = args
                                .get("tabId")
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            crate::browser::tab_screenshot(&client.app, tab_id)
                        }
                        "browser_tab_close" => {
                            let tab_id = args
                                .get("tabId")
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            crate::browser::tab_close(&client.app, tab_id)
                        }
                        "browser_tab_close_all" => crate::browser::tab_close_all(&client.app),
                        #[cfg(target_os = "macos")]
                        "browser_tab_list" => crate::browser::tab_list(),
                        "browser_reveal_tab" => crate::browser::reveal_tab(&client.app, args),
                        _ => Err(crate::i18n::tr(
                            "未知内置浏览器宿主操作。",
                            "Unknown built-in browser host operation.",
                        )
                        .into()),
                    };
                    client.finish_host_call(id, result);
                })
                .is_err()
            {
                self.finish_host_call(
                    backup_id,
                    Err(crate::i18n::tr(
                        "无法执行内置浏览器宿主操作。",
                        "Unable to execute built-in browser host operation.",
                    )
                    .into()),
                );
            }
            return;
        }
        if matches!(
            method.as_str(),
            "ota.host_info"
                | "ota.stage_bundle"
                | "ota.apply_update"
                | "ota.set_channel"
                | "ota.rollback_to_embedded"
        ) {
            let client = self.clone();
            let backup_id = id.clone();
            if thread::Builder::new()
                .name("keyline-ota-host".into())
                .spawn(move || {
                    let ota = client.app.state::<crate::ota::HotUiAssetState>();
                    let result: Reply = match method.as_str() {
                        "ota.host_info" => serde_json::to_value(ota.host_runtime_info())
                            .map_err(|e| e.to_string()),
                        "ota.stage_bundle" => {
                            let res = ota.stage_verified_bundle(args);
                            if res.is_ok() {
                                let _ = client
                                    .app
                                    .emit("ota-state-changed", ota.host_runtime_info());
                            }
                            res
                        }
                        "ota.set_channel" => {
                            let channel = args
                                .get("channel")
                                .and_then(Value::as_str)
                                .unwrap_or("stable");
                            ota.set_channel(channel).and_then(|info| {
                                let _ = client.app.emit("ota-state-changed", &info);
                                serde_json::to_value(info).map_err(|e| e.to_string())
                            })
                        }
                        "ota.rollback_to_embedded" => {
                            ota.rollback_all_to_embedded().and_then(|info| {
                                crate::ota::reload_all_ui_webviews(&client.app);
                                let _ = client.app.emit("ota-state-changed", &info);
                                serde_json::to_value(info).map_err(|e| e.to_string())
                            })
                        }
                        "ota.apply_update" => {
                            let has_pending_runtime = ota.has_pending_runtime();
                            if !has_pending_runtime {
                                match ota.activate_pending_ui_live() {
                                    Ok(Some(trial_ver)) => {
                                        crate::ota::arm_ui_boot_watchdog(&client.app, trial_ver);
                                        crate::ota::reload_all_ui_webviews(&client.app);
                                        let info = ota.host_runtime_info();
                                        let _ = client.app.emit("ota-state-changed", &info);
                                        Ok(json!({
                                            "ok": true,
                                            "mode": "ui_only",
                                            "info": info,
                                        }))
                                    }
                                    Ok(None) => Err("当前没有待生效的界面热更包。".into()),
                                    Err(err) => Err(err),
                                }
                            } else {
                                match ota.promote_pending_runtime() {
                                    Ok(Some(rt_record)) => {
                                        let ui_trial = ota.activate_pending_ui_live().ok().flatten();
                                        let app_clone = client.app.clone();
                                        let _ = thread::Builder::new()
                                            .name("keyline-ota-runtime-swap".into())
                                            .spawn(move || {
                                                thread::sleep(Duration::from_millis(80));
                                                let _ = app_clone
                                                    .state::<AgentState>()
                                                    .hot_restart_worker(&app_clone);
                                                if let Some(ui_ver) = ui_trial {
                                                    crate::ota::arm_ui_boot_watchdog(&app_clone, ui_ver);
                                                    crate::ota::reload_all_ui_webviews(&app_clone);
                                                }
                                                let info = app_clone
                                                    .state::<crate::ota::HotUiAssetState>()
                                                    .host_runtime_info();
                                                let _ = app_clone.emit("ota-state-changed", &info);
                                            });
                                        Ok(json!({
                                            "ok": true,
                                            "mode": "runtime_swap",
                                            "runtimeVersion": rt_record.version,
                                        }))
                                    }
                                    Ok(None) => Err("当前没有待生效的后台热更包。".into()),
                                    Err(err) => Err(err),
                                }
                            }
                        }
                        _ => Err("未知 OTA 宿主操作。".into()),
                    };
                    client.finish_host_call(id, result);
                })
                .is_err()
            {
                self.finish_host_call(backup_id, Err("无法执行 OTA 宿主操作。".into()));
            }
            return;
        }
        if matches!(method.as_str(), "app.request_exit" | "app.apply_staged_update") {
            let client = self.clone();
            let backup_id = id.clone();
            if thread::Builder::new()
                .name("keyline-app-lifecycle-host".into())
                .spawn(move || {
                    let result: Reply = match method.as_str() {
                        "app.request_exit" => {
                            let preserve_daemon = args
                                .get("preserveDaemon")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            let preserve_async = args
                                .get("preserveAsyncCommands")
                                .and_then(Value::as_bool)
                                .unwrap_or(!preserve_daemon);
                            client
                                .app
                                .state::<AgentState>()
                                .set_exit_behavior(preserve_daemon, preserve_async);
                            let app_clone = client.app.clone();
                            let _ = thread::Builder::new()
                                .name("keyline-graceful-exit".into())
                                .spawn(move || {
                                    thread::sleep(Duration::from_millis(60));
                                    app_clone.exit(0);
                                });
                            Ok(json!({
                                "ok": true,
                                "preserveDaemon": preserve_daemon,
                                "preserveAsyncCommands": preserve_async,
                            }))
                        }
                        "app.apply_staged_update" => {
                            crate::updater::apply_staged_update(&client.app, args)
                        }
                        _ => Err(crate::i18n::tr(
                            "未知应用生命周期宿主操作。",
                            "Unknown app lifecycle host operation.",
                        )
                        .into()),
                    };
                    client.finish_host_call(id, result);
                })
                .is_err()
            {
                self.finish_host_call(
                    backup_id,
                    Err(crate::i18n::tr(
                        "无法执行应用生命周期宿主操作。",
                        "Unable to execute app lifecycle host operation.",
                    )
                    .into()),
                );
            }
            return;
        }
        // Legacy native extension host RPCs have been retired; all tools now run in the unified 0-token micro-tool plane.
        let _ = (args, method);
        self.finish_host_call(
            id,
            Err(crate::i18n::tr(
                "旧版原生扩展宿主接口已下线，请使用统一小工具接口。",
                "The legacy native extension host API has been retired. Please use the unified Micro-Tool API.",
            )
            .into()),
        );
    }

    fn finish_host_call(&self, id: Value, result: Reply) {
        let value = match result {
            Ok(result) => json!({ "hostReply": id, "ok": true, "result": result }),
            Err(error) => json!({ "hostReply": id, "ok": false, "error": error }),
        };
        if self.write(value).is_err() {
            self.disconnect(true);
        }
    }

    fn mark_stopped(&self, run_id: &str) {
        let mut stopped = self.stopped_runs.lock().unwrap_or_else(|e| e.into_inner());
        if !stopped.iter().any(|id| id == run_id) {
            stopped.push_back(run_id.into());
        }
        while stopped.len() > 64 {
            stopped.pop_front();
        }
    }

    #[allow(dead_code)]
    fn stopped(&self, run_id: &str) -> bool {
        self.stopped_runs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .any(|id| id == run_id)
    }

    #[allow(dead_code)]
    fn commit_effect(
        &self,
        run_id: Option<&str>,
        action: &dyn Fn() -> Result<(), String>,
    ) -> Result<(), String> {
        let stopped = self.stopped_runs.lock().map_err(|_| worker_error())?;
        if !self.is_live() || run_id.is_none_or(|id| stopped.iter().any(|run| run == id)) {
            return Err(crate::i18n::tr("Agent 已停止该任务。", "Agent has stopped this task.").into());
        }
        action()
    }
}

fn valid_id(value: &str) -> bool {
    value.len() <= 64 && uuid::Uuid::parse_str(value).is_ok()
}

impl SendRequest {
    fn validate(&self) -> Result<(), String> {
        if !valid_id(&self.request_id)
            || self.text.len() > 32 * 1024
            || self.attachments.len() > MAX_ATTACHMENTS
            || self.text.trim().is_empty() && self.attachments.is_empty()
        {
            return Err(crate::i18n::tr(
                "Agent 消息内容无效或超出长度限制。",
                "Agent message is invalid or exceeds the length limit.",
            )
            .into());
        }
        if self.reply_to.as_deref().is_some_and(|id| !valid_id(id))
            || self.task_id.as_deref().is_some_and(|id| !valid_id(id))
            || self
                .topic_anchor_id
                .as_deref()
                .is_some_and(|id| !valid_id(id))
        {
            return Err(crate::i18n::tr(
                "引用的消息或子话题标识无效。",
                "Invalid referenced message or sub-topic ID.",
            )
            .into());
        }
        if self.task_id.is_some() && self.topic_anchor_id.is_some() {
            return Err(
                crate::i18n::tr("请只选择一个话题入口。", "Please select only one topic entry.")
                    .into(),
            );
        }
        Ok(())
    }
}

impl ScheduleDefinition {
    fn validate(&self) -> Result<(), String> {
        if self.title.trim().is_empty()
            || self.title.len() > 480
            || self.text.trim().is_empty()
            || self.text.len() > 32 * 1024
            || self.starts_at <= 0
            || self.time_zone.trim().is_empty()
            || self.time_zone.len() > 128
        {
            return Err(crate::i18n::tr(
                "定时任务内容无效或超出长度限制。",
                "Scheduled task content is invalid or exceeds the length limit.",
            )
            .into());
        }
        Ok(())
    }
}

fn is_allowed_launcher_window(label: &str) -> bool {
    matches!(
        label,
        "launcher"
            | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
            | crate::launcher::DESKTOP_PET_WINDOW_LABEL
            | crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL
    )
}

fn launcher_only(window: &WebviewWindow) -> Result<AppHandle, String> {
    if !is_allowed_launcher_window(window.label()) {
        return Err(crate::i18n::tr(
            "请在主面板或工作台使用 Agent。",
            "Please use Agent from the Launcher or Workspace.",
        )
        .into());
    }
    Ok(window.app_handle().clone())
}

// Internal Rust-to-Daemon control RPCs that WebView windows may never invoke directly.
const INTERNAL_ONLY_RPC_METHODS: &[&str] = &[
    "daemon_ping",
    "daemon_shutdown",
    "background_tick",
    "browser_native_event",
    "request_lookup",
    "background_request_lookup",
    "tool_source_from_picker",
    "artifact_path",
];

fn is_valid_workspace_rpc_method(method: &str) -> bool {
    let bytes = method.as_bytes();
    if !(2..=96).contains(&bytes.len()) {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
    {
        return false;
    }
    !INTERNAL_ONLY_RPC_METHODS.contains(&method)
}

fn normalize_caller_role(label: &str) -> Option<&'static str> {
    match label {
        crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL => Some("workspace"),
        "launcher" => Some("launcher"),
        "settings" => Some("settings"),
        crate::launcher::SCREENSHOT_WINDOW_LABEL => Some("screenshot"),
        crate::launcher::DESKTOP_PET_WINDOW_LABEL => Some("pet"),
        crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL => Some("island"),
        "context" => Some("context"),
        other if crate::launcher::pinned::is_pinned_label(other) => Some("pinned-tool"),
        _ => None,
    }
}

fn extract_quick_context_media(snapshot: &ContextSnapshot) -> (Vec<Value>, Vec<Value>, Vec<Value>) {
    const MAX_QUICK_IMAGES: usize = 4;
    const MAX_QUICK_IMAGE_BYTES: usize = 4 * 1024 * 1024;
    const MAX_QUICK_FILES: usize = 4;
    const MAX_QUICK_FOLDERS: usize = 4;
    const MAX_QUICK_FILE_READ_BYTES: usize = 256 * 1024;
    const MAX_QUICK_TEXT_EXCERPT_CHARS: usize = 14_000;

    let mut images = Vec::new();
    let mut files = Vec::new();
    let mut folders = Vec::new();

    if let Some(img) = snapshot.selected_image.as_ref() {
        if matches!(
            img.mime,
            "image/png" | "image/jpeg" | "image/webp" | "image/gif"
        ) && !img.bytes.is_empty()
            && img.bytes.len() <= MAX_QUICK_IMAGE_BYTES
        {
            images.push(json!({
                "name": img.name,
                "mime": img.mime,
                "base64": STANDARD.encode(&img.bytes),
            }));
        }
    }

    for file in &snapshot.selected_files {
        if matches!(
            file.mime.as_str(),
            "image/png" | "image/jpeg" | "image/webp" | "image/gif"
        ) && images.len() < MAX_QUICK_IMAGES
        {
            if let Ok(bytes) = file.read(MAX_QUICK_IMAGE_BYTES) {
                if !bytes.is_empty() {
                    images.push(json!({
                        "name": file.name,
                        "mime": file.mime,
                        "base64": STANDARD.encode(&bytes),
                    }));
                    continue;
                }
            }
        }
        if files.len() >= MAX_QUICK_FILES {
            continue;
        }
        match file.read_prefix(MAX_QUICK_FILE_READ_BYTES) {
            Ok(bytes) => {
                let size_bytes = file.size;
                let has_nul = bytes.iter().take(4096).any(|&b| b == 0);
                if !has_nul {
                    let utf8_text = match std::str::from_utf8(&bytes) {
                        Ok(s) => Some(s),
                        Err(err) if err.valid_up_to() > 0 && size_bytes > MAX_QUICK_FILE_READ_BYTES as u64 => {
                            std::str::from_utf8(&bytes[..err.valid_up_to()]).ok()
                        }
                        Err(_) => None,
                    };
                    if let Some(utf8) = utf8_text {
                        let excerpt: String =
                            utf8.chars().take(MAX_QUICK_TEXT_EXCERPT_CHARS).collect();
                        files.push(json!({
                            "name": file.name,
                            "mime": file.mime,
                            "sizeBytes": size_bytes,
                            "textExcerpt": excerpt,
                            "truncated": size_bytes > MAX_QUICK_FILE_READ_BYTES as u64
                                || utf8.chars().count() > MAX_QUICK_TEXT_EXCERPT_CHARS,
                        }));
                        continue;
                    }
                }
                files.push(json!({
                    "name": file.name,
                    "mime": file.mime,
                    "sizeBytes": size_bytes,
                    "binary": true,
                }));
            }
            Err(_) => {
                files.push(json!({
                    "name": file.name,
                    "mime": file.mime,
                    "sizeBytes": file.size,
                    "binary": true,
                }));
            }
        }
    }

    for folder in snapshot.selected_folders.iter().take(MAX_QUICK_FOLDERS) {
        let (tree_excerpt, readme_excerpt) = folder.build_overview();
        let mut entry = json!({
            "name": folder.name,
            "path": folder.path,
            "entryCount": folder.entry_count,
            "treeExcerpt": tree_excerpt,
        });
        if let Some(readme) = readme_excerpt {
            entry["readmeExcerpt"] = json!(readme);
        }
        folders.push(entry);
    }

    (images, files, folders)
}

// The settings window also renders the live provider catalogue. Removing a
// package must invalidate its open form even when the window retains focus.
fn settings_receives_plugin_event(event: &str) -> bool {
    matches!(event, "plugin-event" | "plugin-capabilities-changed")
}

// Only return the active workspace's fields needed for desktop matching.
fn context_project_choices(mut projects: Value, org_id: &str) -> Value {
    let Some(items) = projects.as_array_mut() else {
        return json!([]);
    };
    items.retain(|p| {
        p.get("orgId").and_then(Value::as_str) == Some(org_id)
            && p.get("archived").and_then(Value::as_bool) != Some(true)
    });
    for project in items {
        if let Some(fields) = project.as_object_mut() {
            fields.retain(|key, _| {
                matches!(
                    key.as_str(),
                    "id" | "name"
                        | "orgId"
                        | "slug"
                        | "defaultAgentId"
                        | "defaultCwd"
                        | "referencePaths"
                        | "contextUrls"
                        | "sortOrder"
                )
            });
        }
    }
    projects
}

#[tauri::command]
pub(crate) async fn agent_workspace_rpc(
    window: WebviewWindow,
    method: String,
    args: Option<Value>,
    timeout_class: Option<String>,
    stage_attachments: Option<bool>,
) -> Reply {
    let label = window.label().to_owned();
    let Some(caller_role) = normalize_caller_role(label.as_str()) else {
        return Err(crate::i18n::tr(
            "当前窗口无权调用工作台接口。",
            "This window does not have permission to invoke Workspace APIs.",
        )
        .into());
    };
    if !is_valid_workspace_rpc_method(method.as_str()) {
        return Err(
            crate::i18n::tr("不支持的工作台方法。", "Unsupported Workspace method.").into(),
        );
    }
    let mut payload = args.unwrap_or_else(|| json!({}));
    if !payload.is_object() {
        return Err(crate::i18n::tr(
            "工作台请求参数必须是对象。",
            "Workspace request parameters must be an object.",
        )
        .into());
    }
    let caller_meta = json!({
        "callerRole": caller_role,
        "callerWindow": label,
    });
    let timeout_override = timeout_from_class(timeout_class.as_deref());
    if caller_role == "context" && method == "quick_action_routing_get" {
        let app = window.app_handle();
        let mut routing = invoke_with_options(
            app.clone(),
            method.clone(),
            json!({}),
            Some(caller_meta),
            timeout_override,
        )
        .await?;
        if let Some(org_id) = routing.get("orgId").and_then(Value::as_str) {
            let projects = invoke(app.clone(), "projects_list", json!({ "orgId": org_id }))
                .await
                .unwrap_or_else(|_| json!([]));
            routing["projects"] = context_project_choices(projects, org_id);
        }
        return Ok(routing);
    }
    if caller_role == "context" && method == "matter_create" {
        if let Some(ctx_id) = payload.get("contextId").and_then(Value::as_str) {
            if let Some(snapshot) = crate::launcher::active_context_for_id(&window, ctx_id) {
                window
                    .app_handle()
                    .state::<AgentState>()
                    .remember_context(ctx_id, &snapshot);
            }
        }
    }
    if caller_role == "context"
        && matches!(method.as_str(), "context_quick_run" | "context_quick_record")
    {
        if let Some(ctx_id) = payload.get("contextId").and_then(Value::as_str) {
            if let Some(snapshot) = crate::launcher::active_context_for_id(&window, ctx_id) {
                let (ctx_images, ctx_files, ctx_folders) = extract_quick_context_media(&snapshot);
                if !ctx_images.is_empty() && payload.get("images").is_none() {
                    payload["images"] = json!(ctx_images);
                }
                if !ctx_files.is_empty() && payload.get("files").is_none() {
                    payload["files"] = json!(ctx_files);
                }
                if !ctx_folders.is_empty() && payload.get("folders").is_none() {
                    payload["folders"] = json!(ctx_folders);
                }
            }
        }
    }
    let mut draft_attachments: Vec<DraftAttachment> = Vec::new();
    let mut staged_attachments: Vec<PreparedAttachment> = Vec::new();
    let should_stage = stage_attachments.unwrap_or(false)
        || matches!(method.as_str(), "matter_create" | "matter_instruct");
    if should_stage {
        if let Some(raw_attachments) = payload.get("attachments").cloned() {
            if !raw_attachments.is_null() {
                draft_attachments = serde_json::from_value(raw_attachments).map_err(|_| {
                    crate::i18n::tr("附件格式无效。", "Invalid attachment format.").to_owned()
                })?;
                if draft_attachments.len() > MAX_ATTACHMENTS {
                    return Err(crate::i18n::tr(
                        "一条消息最多添加 6 个附件。",
                        "A message can include at most 6 attachments.",
                    )
                    .into());
                }
                if !draft_attachments.is_empty() {
                    let app = window.app_handle().clone();
                    let drafts_for_stage = draft_attachments.clone();
                    staged_attachments = tauri::async_runtime::spawn_blocking(move || {
                        app.state::<AgentState>().stage_attachments(&app, &drafts_for_stage)
                    })
                    .await
                    .map_err(|_| worker_error().to_owned())??;
                    payload["attachments"] = json!(staged_attachments);
                }
            }
        }
    }
    let result = invoke_with_options(
        window.app_handle().clone(),
        method,
        payload,
        Some(caller_meta),
        timeout_override,
    )
    .await;
    if let Ok(ref value) = result {
        if let Some(ids) = value.get("stoppedRunIds").and_then(Value::as_array) {
            let app = window.app_handle().clone();
            let valid_ids: Vec<String> = ids
                .iter()
                .filter_map(Value::as_str)
                .filter(|id| valid_id(id))
                .map(str::to_owned)
                .collect();
            if !valid_ids.is_empty() {
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    if let Ok(client) = app.state::<AgentState>().client(&app) {
                        for id in valid_ids {
                            client.mark_stopped(&id);
                        }
                    }
                })
                .await;
            }
        }
    }
    if result.is_ok() && !draft_attachments.is_empty() {
        window
            .app_handle()
            .state::<AgentState>()
            .consume_attachments(&draft_attachments);
    } else if result.is_err() && !staged_attachments.is_empty() {
        cleanup_staged_attachments(&staged_attachments);
    }
    result
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DroppedFilePayload {
    context_id: String,
    id: String,
    name: String,
    mime: String,
    size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    base64: Option<String>,
    is_image: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    text_excerpt: Option<String>,
    truncated: bool,
}

fn check_attachment_window(window: &WebviewWindow) -> Result<AppHandle, String> {
    if !matches!(
        window.label(),
        "launcher"
            | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
            | crate::launcher::DESKTOP_PET_WINDOW_LABEL
    ) {
        return Err(crate::i18n::tr(
            "当前窗口无权处理附件上传。",
            "This window does not have permission to handle attachment uploads.",
        )
        .into());
    }
    Ok(window.app_handle().clone())
}

#[tauri::command]
pub(crate) async fn agent_upload_begin(
    window: WebviewWindow,
    name: String,
    mime: String,
) -> Result<String, String> {
    let app = check_attachment_window(&window)?;
    let clean_name = files::sanitize_name(&name);
    let clean_mime = normalized_mime(&mime);
    tauri::async_runtime::spawn_blocking(move || {
        let dir = staged_uploads_dir(&app)?;
        let upload_id = uuid::Uuid::new_v4().to_string();
        let path = dir.join(format!("part-{upload_id}"));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(&path).map_err(|_| {
            crate::i18n::tr(
                "无法创建附件暂存文件。",
                "Unable to create staged attachment file.",
            )
            .to_owned()
        })?;
        let state = app.state::<AgentState>();
        let mut pending = state
            .pending_uploads
            .lock()
            .map_err(|_| worker_error().to_owned())?;
        if pending.len() >= MAX_PENDING_CHUNKED_UPLOADS {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(crate::i18n::tr(
                "同时上传的附件过多，请稍后重试。",
                "Too many concurrent attachment uploads. Please try again shortly.",
            )
            .into());
        }
        pending.insert(
            upload_id.clone(),
            PendingChunkedUpload {
                name: clean_name,
                mime: clean_mime,
                path,
                file,
                written: 0,
            },
        );
        Ok(upload_id)
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_upload_chunk(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<u64, String> {
    let app = check_attachment_window(&window)?;
    let upload_id = request
        .headers()
        .get("x-upload-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|id| valid_id(id))
        .ok_or_else(|| crate::i18n::tr("上传标识无效。", "Invalid upload ID.").to_owned())?
        .to_owned();
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(raw) => raw.clone(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err(
                crate::i18n::tr("附件分片格式无效。", "Invalid attachment chunk format.").into(),
            )
        }
    };
    if bytes.is_empty() || bytes.len() > MAX_UPLOAD_CHUNK_BYTES {
        return Err(crate::i18n::tr("附件分片大小无效。", "Invalid attachment chunk size.").into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AgentState>();
        let mut pending = state
            .pending_uploads
            .lock()
            .map_err(|_| worker_error().to_owned())?;
        let entry = pending.get_mut(&upload_id).ok_or_else(|| {
            crate::i18n::tr(
                "上传会话已失效，请重新添加附件。",
                "Upload session has expired. Please add the attachment again.",
            )
            .to_owned()
        })?;
        entry.file.write_all(&bytes).map_err(|_| {
            crate::i18n::tr("写入附件分片失败。", "Failed to write attachment chunk.").to_owned()
        })?;
        entry.written = entry.written.saturating_add(bytes.len() as u64);
        Ok(entry.written)
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_upload_finish(
    window: WebviewWindow,
    upload_id: String,
) -> Result<PickedFile, String> {
    let app = check_attachment_window(&window)?;
    if !valid_id(&upload_id) {
        return Err(crate::i18n::tr("上传标识无效。", "Invalid upload ID.").into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AgentState>();
        let entry = {
            let mut pending = state
                .pending_uploads
                .lock()
                .map_err(|_| worker_error().to_owned())?;
            pending.remove(&upload_id).ok_or_else(|| {
                crate::i18n::tr(
                    "上传会话已失效，请重新添加附件。",
                    "Upload session has expired. Please add the attachment again.",
                )
                .to_owned()
            })?
        };
        let PendingChunkedUpload {
            name,
            mime,
            path,
            mut file,
            written,
        } = entry;
        if written == 0 {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(crate::i18n::tr("附件内容为空。", "Attachment content is empty.").into());
        }
        if file.flush().is_err() {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(crate::i18n::tr(
                "保存附件暂存文件失败。",
                "Failed to save staged attachment file.",
            )
            .into());
        }
        drop(file);
        let ro_file = match fs::File::open(&path) {
            Ok(f) => f,
            Err(_) => {
                let _ = fs::remove_file(&path);
                return Err(crate::i18n::tr(
                    "无法读取暂存附件文件。",
                    "Unable to read staged attachment file.",
                )
                .into());
            }
        };
        let context_file = ContextFile::from_staged_file(name, mime, ro_file, written, path);
        let context_id = uuid::Uuid::new_v4().to_string();
        let picked = PickedFile {
            context_id: context_id.clone(),
            file: context_file.clone(),
        };
        state.remember_grant(ContextGrant {
            context_id,
            image: None,
            files: vec![context_file],
        });
        Ok(picked)
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_upload_abort(
    window: WebviewWindow,
    upload_id: String,
) -> Result<(), String> {
    let app = check_attachment_window(&window)?;
    if !valid_id(&upload_id) {
        return Ok(());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AgentState>();
        if let Ok(mut pending) = state.pending_uploads.lock() {
            if let Some(entry) = pending.remove(&upload_id) {
                drop(entry.file);
                let _ = fs::remove_file(&entry.path);
            }
        }
        Ok(())
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

fn build_dropped_file_payloads(
    opened_files: &[ContextFile],
    context_id: &str,
    material_only: bool,
) -> Vec<DroppedFilePayload> {
    let mut out = Vec::with_capacity(opened_files.len());
    for file in opened_files {
        let is_image = matches!(
            file.mime.as_str(),
            "image/png" | "image/jpeg" | "image/gif" | "image/webp"
        );
        let base64 = if !material_only && is_image && file.size <= MAX_DROPPED_IMAGE_PREVIEW_BYTES {
            file.read(MAX_DROPPED_IMAGE_PREVIEW_BYTES as usize)
                .ok()
                .map(|bytes| STANDARD.encode(&bytes))
        } else {
            None
        };
        let mut text_excerpt = None;
        let mut truncated = false;
        if !material_only && !is_image {
            if let Ok(prefix) = file.read_prefix(MAX_DROPPED_TEXT_EXCERPT_READ_BYTES) {
                if !prefix.iter().take(4096).any(|&b| b == 0) {
                    let utf8_text = match std::str::from_utf8(&prefix) {
                        Ok(s) => Some(s),
                        Err(err)
                            if err.valid_up_to() > 0
                                && file.size > MAX_DROPPED_TEXT_EXCERPT_READ_BYTES as u64 =>
                        {
                            std::str::from_utf8(&prefix[..err.valid_up_to()]).ok()
                        }
                        Err(_) => None,
                    };
                    if let Some(utf8) = utf8_text {
                        const MAX_CHARS: usize = 14_000;
                        text_excerpt = Some(utf8.chars().take(MAX_CHARS).collect());
                        truncated = file.size > MAX_DROPPED_TEXT_EXCERPT_READ_BYTES as u64
                            || utf8.chars().count() > MAX_CHARS;
                    }
                }
            }
        }
        out.push(DroppedFilePayload {
            context_id: context_id.to_owned(),
            id: file.id.clone(),
            name: file.name.clone(),
            mime: file.mime.clone(),
            size: file.size,
            base64,
            is_image,
            text_excerpt,
            truncated,
        });
    }
    out
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum ClipboardFilesResult {
    None,
    Files { files: Vec<DroppedFilePayload> },
    Error { message: String },
}

const MAX_CLIPBOARD_RAW_VIDEO_BYTES: usize = 256 * 1024 * 1024;

#[tauri::command]
pub(crate) async fn agent_read_clipboard_files(
    window: WebviewWindow,
    limit: usize,
) -> Result<ClipboardFilesResult, String> {
    let app = check_attachment_window(&window)?;
    let clamped_limit = limit.min(MAX_ATTACHMENTS);
    tauri::async_runtime::spawn_blocking(move || {
        let paths = crate::system_clipboard::read_file_paths();
        if !paths.is_empty() {
            if clamped_limit == 0 {
                return Ok(ClipboardFilesResult::Error {
                    message: crate::i18n::tr(
                        "每次最多添加 6 个附件，请先移除部分文件。",
                        "You can attach up to 6 files at a time. Remove a file first.",
                    )
                    .to_owned(),
                });
            }
            if paths.len() > clamped_limit {
                return Ok(ClipboardFilesResult::Error {
                    message: if crate::i18n::is_en() {
                        if clamped_limit == 1 {
                            "You can add at most 1 more attachment.".into()
                        } else {
                            format!("You can add at most {clamped_limit} more attachments.")
                        }
                    } else {
                        format!("还可以添加 {clamped_limit} 个附件。")
                    },
                });
            }
            let mut seen = std::collections::HashSet::new();
            let mut opened_files = Vec::with_capacity(paths.len());
            for path in paths {
                if !path.is_absolute() || !seen.insert(path.clone()) {
                    continue;
                }
                let Some(file) = ContextFile::open(&path) else {
                    return Ok(ClipboardFilesResult::Error {
                        message: format!(
                            "{} · {}",
                            path.file_name().unwrap_or_default().to_string_lossy(),
                            crate::i18n::tr(
                                "暂不支持直接粘贴文件夹、空文件或符号链接。",
                                "Pasting folders, empty files, or symlinks is not supported.",
                            )
                        ),
                    });
                };
                opened_files.push(file);
            }
            if opened_files.is_empty() {
                return Ok(ClipboardFilesResult::None);
            }
            let context_id = uuid::Uuid::new_v4().to_string();
            let out = build_dropped_file_payloads(&opened_files, &context_id, false);
            app.state::<AgentState>().remember_grant(ContextGrant {
                context_id,
                image: None,
                files: opened_files,
            });
            return Ok(ClipboardFilesResult::Files { files: out });
        }

        if let Some((bytes, ext)) =
            crate::system_clipboard::read_raw_video(MAX_CLIPBOARD_RAW_VIDEO_BYTES)
        {
            if clamped_limit == 0 {
                return Ok(ClipboardFilesResult::Error {
                    message: crate::i18n::tr(
                        "每次最多添加 6 个附件，请先移除部分文件。",
                        "You can attach up to 6 files at a time. Remove a file first.",
                    )
                    .to_owned(),
                });
            }
            let dir = staged_uploads_dir(&app)?;
            let staged_path = dir.join(format!("clipboard-{}.{ext}", uuid::Uuid::new_v4()));
            write_staged_bytes(&staged_path, &bytes)?;
            let ro_file = match fs::File::open(&staged_path) {
                Ok(f) => f,
                Err(_) => {
                    let _ = fs::remove_file(&staged_path);
                    return Ok(ClipboardFilesResult::Error {
                        message: crate::i18n::tr(
                            "无法读取剪贴板中的视频数据。",
                            "Unable to read video data from the clipboard.",
                        )
                        .to_owned(),
                    });
                }
            };
            let name = format!("clipboard-video.{ext}");
            let mime = crate::context::infer_mime_from_path(std::path::Path::new(&name)).to_owned();
            let context_file =
                ContextFile::from_staged_file(name, mime, ro_file, bytes.len() as u64, staged_path);
            let context_id = uuid::Uuid::new_v4().to_string();
            let out = build_dropped_file_payloads(std::slice::from_ref(&context_file), &context_id, false);
            app.state::<AgentState>().remember_grant(ContextGrant {
                context_id,
                image: None,
                files: vec![context_file],
            });
            return Ok(ClipboardFilesResult::Files { files: out });
        }

        Ok(ClipboardFilesResult::None)
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("读取剪贴板文件失败。", "Failed to read clipboard files.").to_owned()
    })?
}

#[tauri::command]
pub(crate) async fn read_dropped_files(
    window: WebviewWindow,
    paths: Vec<String>,
    material_only: Option<bool>,
) -> Result<Vec<DroppedFilePayload>, String> {
    let app = check_attachment_window(&window)?;
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let material_only = material_only.unwrap_or(false);
    // Material-only requests come from the launcher's explicit selection dialog.
    // These are never dispatched as chat attachments, nor eagerly previewed.
    let max_files = if material_only && window.label() == "launcher" {
        crate::context::MAX_MATERIAL_FILES
    } else {
        MAX_ATTACHMENTS
    };
    if paths.len() > max_files {
        return Err(format!(
            "{} {max_files}",
            crate::i18n::tr("超出单次附件数量上限", "Attachment count exceeds the limit of")
        ));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut seen = std::collections::HashSet::new();
        let mut opened_files: Vec<ContextFile> = Vec::new();
        for raw in paths {
            let path = PathBuf::from(raw);
            let invalid = || {
                format!(
                    "{} · {}",
                    path.file_name().unwrap_or_default().to_string_lossy(),
                    crate::i18n::tr(
                        "请移除目录、重复或不可读的文件后重试。",
                        "Remove folders, duplicates or unreadable files and try again.",
                    )
                )
            };
            if !path.is_absolute() || !seen.insert(path.clone()) {
                return Err(invalid());
            }
            opened_files.push(ContextFile::open(&path).ok_or_else(invalid)?);
        }
        let context_id = uuid::Uuid::new_v4().to_string();
        let out = build_dropped_file_payloads(&opened_files, &context_id, material_only);
        app.state::<AgentState>().remember_grant(ContextGrant {
            context_id,
            image: None,
            files: opened_files,
        });
        Ok(out)
    })
    .await
    .map_err(|_| crate::i18n::tr("读取拖入文件失败。", "Failed to read dropped files.").to_owned())?
}

fn web_link(raw: &str) -> Result<tauri::Url, String> {
    let invalid = || crate::i18n::tr("这个链接无法打开。", "This link cannot be opened.").to_owned();
    if raw.len() > 8192 || raw.chars().any(char::is_control) {
        return Err(invalid());
    }
    let url = tauri::Url::parse(raw).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid());
    }
    Ok(url)
}

#[tauri::command]
pub(crate) async fn agent_open_link(window: WebviewWindow, url: String) -> Result<(), String> {
    if !crate::launcher::pinned::is_pinned_label(window.label()) {
        launcher_only(&window)?;
    }
    let url = web_link(&url)?;
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        let opened = Command::new("/usr/bin/open")
            .arg(url.as_str())
            .status()
            .is_ok_and(|status| status.success());
        #[cfg(target_os = "windows")]
        let opened = crate::platform::open_app(std::path::Path::new(url.as_str())).is_ok();
        opened
            .then_some(())
            .ok_or_else(|| crate::i18n::tr("无法打开链接。", "Unable to open link.").into())
    })
    .await
    .map_err(|_| crate::i18n::tr("无法打开链接。", "Unable to open link.").to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_open_terminal_dir(
    window: WebviewWindow,
    path: String,
) -> Result<(), String> {
    launcher_only(&window)?;
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(crate::i18n::tr("缺少目标目录路径。", "Missing target directory path.").into());
    }
    let target = std::fs::canonicalize(PathBuf::from(trimmed)).map_err(|_| {
        crate::i18n::tr("找不到目标工作目录。", "Target working directory not found.").to_owned()
    })?;
    if !target.is_dir() || target.parent().is_none() {
        return Err(crate::i18n::tr(
            "目标路径不是可打开的工作目录。",
            "Target path is not an openable working directory.",
        )
        .into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        let opened = Command::new("/usr/bin/open")
            .args(["-a", "Terminal"])
            .arg(&target)
            .status()
            .is_ok_and(|status| status.success());
        #[cfg(target_os = "windows")]
        let opened = crate::platform::open_terminal_dir(&target).is_ok();
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let opened = false;
        opened.then_some(()).ok_or_else(|| {
            crate::i18n::tr(
                "无法在系统终端中打开该目录。",
                "Unable to open this directory in the system terminal.",
            )
            .into()
        })
    })
    .await
    .map_err(|_| {
        crate::i18n::tr(
            "无法在系统终端中打开该目录。",
            "Unable to open this directory in the system terminal.",
        )
        .to_owned()
    })?
}

#[tauri::command]
pub(crate) async fn agent_open_org_dir(
    app: AppHandle,
    window: WebviewWindow,
    path: String,
) -> Result<(), String> {
    launcher_only(&window)?;
    let data_dir = data_directory(&app)?;
    let target = std::fs::canonicalize(PathBuf::from(path.trim())).map_err(|_| {
        crate::i18n::tr(
            "找不到该组织的工作空间目录。",
            "Organization workspace directory not found.",
        )
        .to_owned()
    })?;
    let allowed_roots = [data_dir.join("workspaces"), data_dir.join("orgs")];
    let allowed = allowed_roots.iter().any(|root| {
        std::fs::canonicalize(root)
            .map(|canonical_root| target.starts_with(&canonical_root) && target != canonical_root)
            .unwrap_or(false)
    });
    if !target.is_dir() || !allowed {
        return Err(crate::i18n::tr(
            "目录路径超出允许的组织工作区范围。",
            "Directory path is outside the allowed organization workspace.",
        )
        .into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        let opened = Command::new("/usr/bin/open")
            .arg(&target)
            .status()
            .is_ok_and(|status| status.success());
        #[cfg(target_os = "windows")]
        let opened = crate::platform::open_app(&target).is_ok();
        opened.then_some(()).ok_or_else(|| {
            crate::i18n::tr("无法打开组织目录。", "Unable to open organization directory.").into()
        })
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("无法打开组织目录。", "Unable to open organization directory.").to_owned()
    })?
}

async fn invoke(app: AppHandle, method: &'static str, args: Value) -> Reply {
    tauri::async_runtime::spawn_blocking(move || app.state::<AgentState>().call(&app, method, args))
        .await
        .map_err(|_| worker_error())?
}

async fn invoke_with_options(
    app: AppHandle,
    method: String,
    args: Value,
    meta: Option<Value>,
    timeout_override: Option<Duration>,
) -> Reply {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AgentState>()
            .call_with_options(&app, &method, args, meta, timeout_override)
    })
    .await
    .map_err(|_| worker_error())?
}

#[tauri::command]
pub(crate) async fn agent_snapshot(
    window: WebviewWindow,
    before_run_id: Option<String>,
    channel_id: Option<String>,
) -> Reply {
    let mut args = json!({});
    if let Some(id) = before_run_id {
        args["beforeRunId"] = json!(id);
    }
    if let Some(channel_id) = channel_id {
        args["channelId"] = json!(channel_id);
    }
    invoke(launcher_only(&window)?, "snapshot", args).await
}

#[tauri::command]
pub(crate) async fn agent_history_anchor(window: WebviewWindow, message_id: String) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&message_id) {
        return Err(crate::i18n::tr("原消息标识无效。", "Invalid original message ID.").into());
    }
    invoke(app, "history_anchor", json!({ "messageId": message_id })).await
}

#[tauri::command]
pub(crate) async fn agent_restart(window: WebviewWindow, channel_id: Option<String>) -> Reply {
    let app = launcher_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let agent = app.state::<AgentState>();
        let _submission = agent.submitting.try_lock().map_err(|_| {
            crate::i18n::tr(
                "Agent 正在提交消息，请稍后重试。",
                "Agent is submitting a message. Please try again shortly.",
            )
        })?;
        let args = channel_id.map_or_else(|| json!({}), |id| json!({ "channelId": id }));
        agent.call(&app, "restart", args)
    })
    .await
    .map_err(|_| worker_error())?
}

#[tauri::command]
pub(crate) async fn agent_tool_output(
    window: WebviewWindow,
    run_id: String,
    tool_call_id: String,
) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&run_id) || tool_call_id.trim().is_empty() {
        return Err(crate::i18n::tr("搜索记录标识无效。", "Invalid search record ID.").into());
    }
    invoke(
        app,
        "tool_output",
        json!({ "runId": run_id, "toolCallId": tool_call_id }),
    )
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PickedFile {
    context_id: String,
    #[serde(flatten)]
    file: ContextFile,
}

#[tauri::command]
pub(crate) async fn agent_pick_files(
    window: WebviewWindow,
    state: State<'_, files::FileSaveState>,
    limit: usize,
) -> Result<Vec<PickedFile>, String> {
    let app = launcher_only(&window)?;
    if !(1..=MAX_ATTACHMENTS).contains(&limit) {
        return Err(crate::i18n::tr(
            "一条消息最多添加 6 个附件。",
            "A message can include at most 6 attachments.",
        )
        .into());
    }
    let slot = files::window_slot(window.label()).ok_or_else(|| {
        crate::i18n::tr(
            "当前窗口无法选择附件。",
            "Attachments cannot be selected from this window.",
        )
    })?;
    let _dialog = state.begin(slot)?;
    tauri::async_runtime::spawn_blocking(move || {
        let selected = files::pick_files(
            &window,
            crate::i18n::tr("添加 Agent 附件", "Add Agent Attachments"),
        )?;
        if selected.is_empty() {
            return Ok(Vec::new());
        }
        if selected.len() > limit {
            return Err(if crate::i18n::is_en() {
                if limit == 1 {
                    "You can add at most 1 more attachment.".into()
                } else {
                    format!("You can add at most {limit} more attachments.")
                }
            } else {
                format!("还可以添加 {limit} 个附件。")
            });
        }
        let mut paths = std::collections::HashSet::new();
        let mut attachments = Vec::new();
        for path in selected {
            let Some(file) = ContextFile::open(&path) else {
                return Err(crate::i18n::tr(
                    "无法添加所选文件（暂不支持空文件、目录或符号链接）。",
                    "Unable to add the selected file (empty files, directories, and symlinks are not supported).",
                )
                .into());
            };
            if paths.insert(path) {
                attachments.push(file);
            }
        }
        let context_id = uuid::Uuid::new_v4().to_string();
        let result = attachments
            .iter()
            .cloned()
            .map(|file| PickedFile {
                context_id: context_id.clone(),
                file,
            })
            .collect();
        app.state::<AgentState>().remember_grant(ContextGrant {
            context_id,
            image: None,
            files: attachments,
        });
        Ok(result)
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("无法打开附件选择窗口。", "Unable to open the attachment picker.")
    })?
}

// Keep paths in the trusted host. A tool can request a picker but cannot pass
// a path, and cancellation never registers a source.
#[tauri::command]
pub(crate) async fn tool_pick_data_source(
    window: WebviewWindow,
    session_id: String,
    tool_id: String,
    kind: String,
) -> Reply {
    if !matches!(
        normalize_caller_role(window.label()),
        Some("workspace" | "launcher" | "settings" | "screenshot" | "pet" | "island" | "pinned-tool")
    ) || !matches!(kind.as_str(), "file" | "folder")
    {
        return Err("当前窗口不能选择报表来源。".into());
    }
    let app = window.app_handle().clone();
    let folder = kind == "folder";
    let selected = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        let _dialog = window.state::<files::FileSaveState>().begin(window.label())?;
        if folder {
            return files::pick_folder(&window, crate::i18n::tr(
                "授权持续读取此文件夹中最新的报表（不含子目录）",
                "Allow ongoing access to the latest report in this folder only",
            ));
        }
        files::pick_report(&window)
    }).await.map_err(|_| worker_error())??;
    let Some(path) = selected else { return Ok(Value::Null); };
    invoke(app, "tool_source_from_picker", json!({
        "sessionId": session_id, "toolId": tool_id, "kind": kind, "path": path,
    })).await
}

#[tauri::command]
pub(crate) async fn agent_pick_directory(
    window: WebviewWindow,
    state: State<'_, files::FileSaveState>,
    title: Option<String>,
) -> Result<Option<String>, String> {
    let _app = launcher_only(&window)?;
    let slot = files::window_slot(window.label()).ok_or_else(|| {
        crate::i18n::tr(
            "当前窗口无法选择文件夹。",
            "Folders cannot be selected from this window.",
        )
    })?;
    let _dialog = state.begin(slot)?;
    let dialog_title = title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 120)
        .unwrap_or_else(|| crate::i18n::tr("选择小工具文件夹", "Select Micro-Tool Folder"))
        .to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = files::pick_folder(&window, &dialog_title)? else {
            return Ok(None);
        };
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|_| crate::i18n::tr("无法打开文件夹选择窗口。", "Unable to open the folder picker."))?
}

#[tauri::command]
pub(crate) async fn agent_runtime_pick_executable(
    window: WebviewWindow,
    title: Option<String>,
) -> Result<Option<String>, String> {
    if !matches!(
        window.label(),
        "settings" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
    ) {
        return Err(crate::i18n::tr(
            "请在设置中选择本地引擎路径。",
            "Please select the local runtime path in Settings.",
        )
        .into());
    }
    let app = window.app_handle().clone();
    let dialog_title = title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 120)
        .unwrap_or_else(|| crate::i18n::tr("选择引擎可执行文件", "Select Runtime Executable"))
        .to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let _dialog = app.state::<files::FileSaveState>().begin(window.label())?;
        let selected = app
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(&dialog_title)
            .blocking_pick_file();
        let Some(file) = selected else {
            return Ok(None);
        };
        let path = file.into_path().map_err(|_| {
            crate::i18n::tr("请选择本地可执行文件。", "Please select a local executable file.")
        })?;
        let info = fs::metadata(&path).map_err(|_| {
            crate::i18n::tr("无法读取所选文件。", "Unable to read the selected file.")
        })?;
        if !info.is_file() {
            return Err(crate::i18n::tr(
                "请选择可执行文件而不是文件夹。",
                "Please select an executable file, not a folder.",
            )
            .into());
        }
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|_| crate::i18n::tr("无法打开文件选择窗口。", "Unable to open the file picker."))?
}

#[tauri::command]
pub(crate) async fn agent_runtime_open_url(
    window: WebviewWindow,
    url: String,
) -> Result<(), String> {
    if !matches!(
        window.label(),
        "settings" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
    ) {
        return Err(crate::i18n::tr(
            "请在设置中打开授权页面。",
            "Please open the authorization page from Settings.",
        )
        .into());
    }
    let parsed = web_link(&url)?;
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        let opened = Command::new("/usr/bin/open")
            .arg(parsed.as_str())
            .status()
            .is_ok_and(|status| status.success());
        #[cfg(target_os = "windows")]
        let opened = crate::platform::open_app(std::path::Path::new(parsed.as_str())).is_ok();
        opened.then_some(()).ok_or_else(|| {
            crate::i18n::tr("无法打开授权链接。", "Unable to open authorization link.").into()
        })
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("无法打开授权链接。", "Unable to open authorization link.").to_owned()
    })?
}

#[cfg(target_os = "macos")]
fn posix_shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[tauri::command]
pub(crate) async fn agent_runtime_open_terminal_login(
    window: WebviewWindow,
    executable: String,
    args: Vec<String>,
    env: Option<std::collections::HashMap<String, String>>,
) -> Result<(), String> {
    if !matches!(
        window.label(),
        "settings" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
    ) {
        return Err(crate::i18n::tr(
            "请在设置中启动终端登录。",
            "Please launch terminal login from Settings.",
        )
        .into());
    }
    let exe_trimmed = executable.trim().to_owned();
    if exe_trimmed.is_empty() || exe_trimmed.chars().any(|c| c.is_control()) {
        return Err(crate::i18n::tr(
            "无效的引擎可执行文件路径。",
            "Invalid runtime executable path.",
        )
        .into());
    }
    // npm shims may resolve to node.exe with an absolute JS entry in argv[0].
    let max_arg_bytes = if cfg!(target_os = "windows") { 4096 } else { 200 };
    if args.len() > 8 || args.iter().any(|a| a.len() > max_arg_bytes || a.chars().any(|c| c.is_control())) {
        return Err(crate::i18n::tr("无效的登录参数。", "Invalid login arguments.").into());
    }
    let mut validated_env: Vec<(String, String)> = Vec::new();
    if let Some(env_map) = env {
        if env_map.len() > 16 {
            return Err(crate::i18n::tr("登录环境变量数量过多。", "Too many login environment variables.").into());
        }
        for (k, v) in env_map {
            let key = k.trim().to_owned();
            let valid_key = !key.is_empty()
                && key.len() <= 128
                && key
                    .chars()
                    .enumerate()
                    .all(|(i, c)| {
                        if i == 0 {
                            c.is_ascii_alphabetic() || c == '_'
                        } else {
                            c.is_ascii_alphanumeric() || c == '_'
                        }
                    });
            if !valid_key || v.len() > 2048 || v.chars().any(|c| c.is_control()) {
                return Err(crate::i18n::tr("无效的登录环境变量。", "Invalid login environment variable.").into());
            }
            validated_env.push((key, v));
        }
        validated_env.sort_by(|a, b| a.0.cmp(&b.0));
    }
    let exe_path = PathBuf::from(&exe_trimmed);
    let meta = fs::metadata(&exe_path).map_err(|_| {
        crate::i18n::tr(
            "找不到指定的引擎可执行文件。",
            "Specified runtime executable not found.",
        )
    })?;
    if !meta.is_file() {
        return Err(crate::i18n::tr(
            "指定的引擎路径不是可执行文件。",
            "Specified runtime path is not an executable file.",
        )
        .into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::fs::PermissionsExt;
            let nonce = std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let script_path = std::env::temp_dir().join(format!(
                "keyline-cli-login-{}-{nonce}.command",
                std::process::id()
            ));
            let mut cmd_parts = vec![posix_shell_quote(&exe_trimmed)];
            for arg in &args {
                cmd_parts.push(posix_shell_quote(arg));
            }
            let mut env_lines = String::new();
            for (k, v) in &validated_env {
                env_lines.push_str(&format!("export {}={}\n", k, posix_shell_quote(v)));
            }
            let script = format!(
                "#!/bin/sh\nrm -f -- {}\n{}{}\n",
                posix_shell_quote(&script_path.to_string_lossy()),
                env_lines,
                cmd_parts.join(" "),
            );
            fs::write(&script_path, script).map_err(|_| {
                crate::i18n::tr(
                    "无法创建终端登录启动脚本。",
                    "Unable to create terminal login launch script.",
                )
            })?;
            fs::set_permissions(&script_path, fs::Permissions::from_mode(0o700)).map_err(|_| {
                crate::i18n::tr(
                    "无法设置启动脚本权限。",
                    "Unable to set launch script permissions.",
                )
            })?;
            let ok = Command::new("/usr/bin/open")
                .args(["-a", "Terminal"])
                .arg(&script_path)
                .status()
                .is_ok_and(|s| s.success());
            if !ok {
                let _ = fs::remove_file(&script_path);
                return Err(
                    crate::i18n::tr("无法打开 macOS 终端。", "Unable to open macOS Terminal.")
                        .into(),
                );
            }
            Ok(())
        }
        #[cfg(target_os = "windows")]
        {
            use windows_sys::Win32::System::Threading::CREATE_NEW_CONSOLE;

            let ext = exe_path.extension().and_then(|s| s.to_str()).unwrap_or("").to_ascii_lowercase();
            if !exe_path.is_absolute() || !matches!(ext.as_str(), "exe" | "cmd" | "bat") {
                return Err(crate::i18n::tr(
                    "请指定 Windows 可执行文件的完整路径。",
                    "Select a Windows executable using its full path.",
                ).to_owned());
            }
            // Rust invokes batch files via cmd. Only simple login arguments are
            // allowed for this fallback. Standard npm shims use node.exe directly.
            if ext != "exe" && std::iter::once(&exe_trimmed).chain(args.iter()).any(|value| {
                value.contains(['"', '%', '!', '^', '&', '|', '<', '>'])
            }) {
                return Err(crate::i18n::tr(
                    "此批处理文件无法安全启动，请指定 .exe 或 Node.js 入口。",
                    "This batch file cannot be launched safely. Select an .exe or Node.js entry.",
                ).to_owned());
            }
            // Pass arguments and environment as process data. In particular, do
            // not write account credentials into a temporary script or argv.
            let clean_exe_path = dunce::simplified(&exe_path);
            let mut child = Command::new(clean_exe_path)
                .args(args)
                .envs(validated_env)
                .creation_flags(CREATE_NEW_CONSOLE)
                .spawn()
                .map_err(|error| format!("{} ({error})", crate::i18n::tr(
                    "无法启动登录终端。", "Unable to launch the sign-in terminal.",
                )))?;
            if let Ok(Some(status)) = child.try_wait() {
                if !status.success() {
                    return Err(crate::i18n::tr(
                        "登录命令启动失败，请检查引擎路径。", "Sign-in failed to start. Check the runtime path.",
                    ).to_owned());
                }
            }
            Ok(())
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = (&exe_trimmed, &args, &validated_env);
            Err(crate::i18n::tr(
                "当前系统暂不支持自动拉起终端，请复制登录命令手动执行。",
                "Automatic terminal launch is not supported on this platform yet. Please copy the login command and run it manually.",
            )
            .into())
        }
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("无法启动终端登录。", "Unable to launch terminal login.").to_owned()
    })?
}

#[tauri::command]
pub(crate) async fn agent_send(window: WebviewWindow, request: SendRequest) -> Reply {
    let app = launcher_only(&window)?;
    request.validate()?;
    tauri::async_runtime::spawn_blocking(move || {
        let agent = app.state::<AgentState>();
        let _submission = agent.submitting.try_lock().map_err(|_| {
            crate::i18n::tr(
                "Agent 正在提交另一条消息。",
                "Agent is already submitting another message.",
            )
        })?;
        let previous = agent.call(
            &app,
            "request_lookup",
            json!({ "requestId": request.request_id }),
        )?;
        if !previous.is_null() {
            return Ok(previous);
        }
        let attachments = agent.stage_attachments(&app, &request.attachments)?;
        let mut args_map = request.extra;
        args_map.insert("requestId".into(), json!(request.request_id));
        args_map.insert("text".into(), json!(request.text));
        args_map.insert("attachments".into(), json!(attachments));
        if let Some(reply_to) = request.reply_to {
            args_map.insert("replyTo".into(), json!(reply_to));
        }
        if let Some(task_id) = request.task_id {
            args_map.insert("taskId".into(), json!(task_id));
        }
        if let Some(topic_anchor_id) = request.topic_anchor_id {
            args_map.insert("topicAnchorId".into(), json!(topic_anchor_id));
        }
        let args = Value::Object(args_map);
        let response = match agent.call(&app, "send", args) {
            Ok(resp) => resp,
            Err(error) => {
                cleanup_staged_attachments(&attachments);
                return Err(error);
            }
        };
        agent.consume_attachments(&request.attachments);
        Ok(response)
    })
    .await
    .map_err(|_| worker_error())?
}

#[tauri::command]
pub(crate) async fn agent_stop(window: WebviewWindow, run_id: String) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&run_id) {
        return Err(crate::i18n::tr("Agent 任务 ID 无效。", "Invalid Agent task ID.").into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let agent = app.state::<AgentState>();
        let client = agent.client(&app)?;
        client.mark_stopped(&run_id);
        agent.call_client(&client, "stop", json!({ "runId": run_id }))
    })
    .await
    .map_err(|_| worker_error())?
}

#[tauri::command]
pub(crate) async fn agent_task_list(
    window: WebviewWindow,
    before_task_id: Option<String>,
    channel_id: Option<String>,
) -> Reply {
    let app = launcher_only(&window)?;
    if before_task_id.as_deref().is_some_and(|id| !valid_id(id)) {
        return Err(crate::i18n::tr("后台任务 ID 无效。", "Invalid background task ID.").into());
    }
    let mut args = json!({});
    if let Some(id) = before_task_id {
        args["beforeTaskId"] = json!(id);
    }
    if let Some(channel_id) = channel_id {
        args["channelId"] = json!(channel_id);
    }
    invoke(app, "background_snapshot", args).await
}

#[tauri::command]
pub(crate) async fn agent_task_detail(window: WebviewWindow, task_id: String) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&task_id) {
        return Err(crate::i18n::tr("后台任务 ID 无效。", "Invalid background task ID.").into());
    }
    invoke(app, "background_detail", json!({ "taskId": task_id })).await
}

#[tauri::command]
pub(crate) async fn agent_task_create_topic(
    window: WebviewWindow,
    message_id: String,
    title: Option<String>,
) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&message_id) {
        return Err(crate::i18n::tr("原消息标识无效。", "Invalid original message ID.").into());
    }
    if title.as_ref().is_some_and(|title| title.len() > 320) {
        return Err(crate::i18n::tr("子话题标题过长。", "Sub-topic title is too long.").into());
    }
    let mut args = json!({ "messageId": message_id });
    if let Some(title) = title {
        args["title"] = json!(title);
    }
    invoke(app, "topic_create", args).await
}

#[tauri::command]
pub(crate) async fn agent_task_move(window: WebviewWindow, run_id: String) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&run_id) {
        return Err(crate::i18n::tr("Agent 任务 ID 无效。", "Invalid Agent task ID.").into());
    }
    invoke(app, "background_move", json!({ "runId": run_id })).await
}

#[tauri::command]
pub(crate) async fn agent_task_submit(window: WebviewWindow, request: BackgroundRequest) -> Reply {
    let app = launcher_only(&window)?;
    let BackgroundRequest {
        message,
        title,
        assignee_agent_id,
        reviewer_agent_id,
    } = request;
    message.validate()?;
    if title.as_ref().is_some_and(|title| title.len() > 480) {
        return Err(
            crate::i18n::tr("后台任务标题过长。", "Background task title is too long.").into(),
        );
    }
    tauri::async_runtime::spawn_blocking(move || {
        let agent = app.state::<AgentState>();
        let _submission = agent.submitting.try_lock().map_err(|_| {
            crate::i18n::tr(
                "Agent 正在提交另一条消息。",
                "Agent is already submitting another message.",
            )
        })?;
        let client = agent.client(&app)?;
        let previous = agent.call_client(
            &client,
            "background_request_lookup",
            json!({ "requestId": message.request_id }),
        )?;
        if !previous.is_null() {
            agent.consume_attachments(&message.attachments);
            return Ok(previous);
        }
        let attachments = agent.stage_attachments(&app, &message.attachments)?;
        let mut args_map = message.extra;
        args_map.insert("requestId".into(), json!(message.request_id));
        args_map.insert("text".into(), json!(message.text));
        args_map.insert("attachments".into(), json!(attachments));
        if let Some(title) = title {
            args_map.insert("title".into(), json!(title));
        }
        if let Some(assignee) = assignee_agent_id.or_else(|| {
            args_map
                .get("agentId")
                .and_then(Value::as_str)
                .map(str::to_owned)
        }) {
            args_map.insert("assigneeAgentId".into(), json!(assignee));
        }
        if let Some(reviewer) = reviewer_agent_id {
            args_map.insert("reviewerAgentId".into(), json!(reviewer));
        }
        let args = Value::Object(args_map);
        let response = match agent.call_client(&client, "background_submit", args) {
            Ok(resp) => resp,
            Err(error) => {
                cleanup_staged_attachments(&attachments);
                return Err(error);
            }
        };
        agent.consume_attachments(&message.attachments);
        Ok(response)
    })
    .await
    .map_err(|_| worker_error())?
}

#[tauri::command]
pub(crate) async fn agent_task_stop(window: WebviewWindow, task_id: String) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&task_id) {
        return Err(crate::i18n::tr("后台任务 ID 无效。", "Invalid background task ID.").into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let agent = app.state::<AgentState>();
        let client = agent.client(&app)?;
        let stopped =
            agent.call_client(&client, "background_stop", json!({ "taskId": task_id }))?;
        if let Some(id) = stopped["runId"].as_str().filter(|id| valid_id(id)) {
            client.mark_stopped(id);
        }
        Ok(stopped)
    })
    .await
    .map_err(|_| worker_error())?
}

#[tauri::command]
pub(crate) async fn agent_task_retry(window: WebviewWindow, task_id: String) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&task_id) {
        return Err(crate::i18n::tr("后台任务 ID 无效。", "Invalid background task ID.").into());
    }
    invoke(app, "background_retry", json!({ "taskId": task_id })).await
}

#[tauri::command]
pub(crate) async fn agent_schedule_create(
    window: WebviewWindow,
    request: ScheduleRequest,
) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&request.request_id) {
        return Err(
            crate::i18n::tr("定时任务请求 ID 无效。", "Invalid scheduled task request ID.").into(),
        );
    }
    request.definition.validate()?;
    invoke(app, "schedule_create", json!(request)).await
}

#[tauri::command]
pub(crate) async fn agent_schedule_update(
    window: WebviewWindow,
    schedule_id: String,
    request: ScheduleDefinition,
) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&schedule_id) {
        return Err(crate::i18n::tr("定时任务 ID 无效。", "Invalid scheduled task ID.").into());
    }
    request.validate()?;
    let mut args = json!(request);
    args["scheduleId"] = json!(schedule_id);
    invoke(app, "schedule_update", args).await
}

#[tauri::command]
pub(crate) async fn agent_schedule_set_enabled(
    window: WebviewWindow,
    schedule_id: String,
    enabled: bool,
) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&schedule_id) {
        return Err(crate::i18n::tr("定时任务 ID 无效。", "Invalid scheduled task ID.").into());
    }
    invoke(
        app,
        "schedule_set_enabled",
        json!({ "scheduleId": schedule_id, "enabled": enabled }),
    )
    .await
}

#[tauri::command]
pub(crate) async fn agent_schedule_delete(window: WebviewWindow, schedule_id: String) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&schedule_id) {
        return Err(crate::i18n::tr("定时任务 ID 无效。", "Invalid scheduled task ID.").into());
    }
    invoke(app, "schedule_delete", json!({ "scheduleId": schedule_id })).await
}

#[tauri::command]
pub(crate) async fn agent_skills_list(window: WebviewWindow) -> Reply {
    invoke(skill_settings_window(&window)?, "skills_list", json!({})).await
}

fn skill_settings_window(window: &WebviewWindow) -> Result<AppHandle, String> {
    if !matches!(
        window.label(),
        "settings" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
    ) {
        return Err(crate::i18n::tr(
            "请在 Agent 设置中管理技能。",
            "Please manage Skills in Agent Settings.",
        )
        .into());
    }
    Ok(window.app_handle().clone())
}

#[tauri::command]
pub(crate) async fn agent_skill_set_enabled(
    window: WebviewWindow,
    id: String,
    enabled: bool,
) -> Reply {
    invoke(
        skill_settings_window(&window)?,
        "skill_set_enabled",
        json!({ "id": id, "enabled": enabled }),
    )
    .await
}

#[tauri::command]
pub(crate) async fn agent_skill_pick(window: WebviewWindow) -> Result<Option<String>, String> {
    let app = skill_settings_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _dialog = app.state::<files::FileSaveState>().begin(window.label())?;
        let selected = app
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(crate::i18n::tr("导入 SKILL.md", "Import SKILL.md"))
            .add_filter("Markdown", &["md"])
            .blocking_pick_file();
        let Some(file) = selected else {
            return Ok(None);
        };
        let path = file.into_path().map_err(|_| {
            crate::i18n::tr("请选择本地 SKILL.md 文件。", "Please select a local SKILL.md file.")
        })?;
        if !path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("SKILL.md"))
        {
            return Err(crate::i18n::tr(
                "请选择技能目录中的 SKILL.md 文件。",
                "Please select a SKILL.md file inside a Skill directory.",
            )
            .into());
        }
        let info = fs::metadata(&path).map_err(|_| {
            crate::i18n::tr("无法读取所选的技能文件。", "Unable to read the selected Skill file.")
        })?;
        if !info.is_file() || info.len() > MAX_SKILL_BYTES as u64 {
            return Err(crate::i18n::tr(
                "请选择不超过 64 KiB 的 SKILL.md 文件。",
                "Please select a SKILL.md file no larger than 64 KiB.",
            )
            .into());
        }
        let mut markdown = String::new();
        fs::File::open(path)
            .map_err(|_| {
                crate::i18n::tr(
                    "无法打开所选的技能文件。",
                    "Unable to open the selected Skill file.",
                )
            })?
            .take((MAX_SKILL_BYTES + 1) as u64)
            .read_to_string(&mut markdown)
            .map_err(|_| {
                crate::i18n::tr(
                    "无法读取文本，请检查文件是否使用 UTF-8 编码。",
                    "Unable to read file text. Please make sure the file is UTF-8 encoded.",
                )
            })?;
        if markdown.len() > MAX_SKILL_BYTES {
            return Err(crate::i18n::tr("技能文件超过 64 KiB。", "Skill file exceeds 64 KiB.").into());
        }
        Ok(Some(markdown))
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("无法打开技能文件选择窗口。", "Unable to open the Skill file picker.")
    })?
}

#[tauri::command]
pub(crate) async fn agent_skill_import(
    window: WebviewWindow,
    markdown: String,
    replace: bool,
) -> Reply {
    let app = skill_settings_window(&window)?;
    if markdown.len() > MAX_SKILL_BYTES {
        return Err(crate::i18n::tr("技能文件超过 64 KiB。", "Skill file exceeds 64 KiB.").into());
    }
    invoke(
        app,
        "skill_import",
        json!({ "markdown": markdown, "replace": replace }),
    )
    .await
}

#[tauri::command]
pub(crate) async fn agent_skill_remove(window: WebviewWindow, id: String) -> Reply {
    invoke(
        skill_settings_window(&window)?,
        "skill_remove",
        json!({ "id": id }),
    )
    .await
}

#[tauri::command]
pub(crate) async fn agent_skill_pick_folder(
    window: WebviewWindow,
) -> Result<Option<String>, String> {
    let app = skill_settings_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _dialog = app.state::<files::FileSaveState>().begin(window.label())?;
        let Some(path) = files::pick_folder(
            &window,
            crate::i18n::tr(
                "选择技能文件夹（含 SKILL.md）",
                "Select Skill Folder (Containing SKILL.md)",
            ),
        )?
        else {
            return Ok(None);
        };
        let info = fs::metadata(&path).map_err(|_| {
            crate::i18n::tr(
                "无法读取所选的技能文件夹。",
                "Unable to read the selected Skill folder.",
            )
        })?;
        if !info.is_dir() {
            return Err(crate::i18n::tr(
                "请选择包含 SKILL.md 的技能文件夹。",
                "Please select a Skill folder containing SKILL.md.",
            )
            .into());
        }
        let has_skill_doc = fs::read_dir(&path)
            .map_err(|_| {
                crate::i18n::tr(
                    "无法读取所选文件夹内容。",
                    "Unable to read the contents of the selected folder.",
                )
            })?
            .flatten()
            .any(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.eq_ignore_ascii_case("SKILL.md"))
                    && entry.path().is_file()
            });
        if !has_skill_doc {
            return Err(crate::i18n::tr(
                "所选文件夹根目录下未找到 SKILL.md，请直接选择单个技能文件夹。",
                "SKILL.md was not found in the root of the selected folder. Please select a single Skill folder directly.",
            )
            .into());
        }
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|_| {
        crate::i18n::tr(
            "无法打开技能文件夹选择窗口。",
            "Unable to open the Skill folder picker.",
        )
    })?
}

#[tauri::command]
pub(crate) async fn agent_sync_pick_folder(
    window: WebviewWindow,
    title: Option<String>,
) -> Result<Option<String>, String> {
    let app = skill_settings_window(&window)?;
    let dialog_title = title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 120)
        .unwrap_or_else(|| crate::i18n::tr("选择云同步文件夹", "Select Cloud Sync Folder"))
        .to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let _dialog = app.state::<files::FileSaveState>().begin(window.label())?;
        let Some(path) = files::pick_folder(&window, &dialog_title)? else {
            return Ok(None);
        };
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|_| crate::i18n::tr("无法打开文件夹选择窗口。", "Unable to open the folder picker."))?
}

#[tauri::command]
pub(crate) async fn agent_skill_import_dir(
    window: WebviewWindow,
    dir_path: String,
    replace: bool,
) -> Reply {
    invoke(
        skill_settings_window(&window)?,
        "skill_import_dir",
        json!({ "dirPath": dir_path, "replace": replace }),
    )
    .await
}

#[tauri::command]
pub(crate) async fn agent_skills_discover_local(window: WebviewWindow) -> Reply {
    invoke(
        skill_settings_window(&window)?,
        "skills_discover_local",
        json!({}),
    )
    .await
}

#[tauri::command]
pub(crate) async fn agent_skills_reload(window: WebviewWindow) -> Reply {
    invoke(
        skill_settings_window(&window)?,
        "skills_reload",
        json!({}),
    )
    .await
}

#[tauri::command]
pub(crate) async fn agent_skills_remote_browse(
    window: WebviewWindow,
    repo_url: String,
    ref_name: Option<String>,
    subpath: Option<String>,
    force_refresh: Option<bool>,
) -> Reply {
    let mut payload = json!({
        "repoUrl": repo_url,
        "forceRefresh": force_refresh.unwrap_or(true),
    });
    if let Some(r) = ref_name.filter(|s| !s.trim().is_empty()) {
        payload["ref"] = json!(r);
    }
    if let Some(sub) = subpath.filter(|s| !s.trim().is_empty()) {
        payload["subpath"] = json!(sub);
    }
    invoke(
        skill_settings_window(&window)?,
        "skills_remote_browse",
        payload,
    )
    .await
}

#[tauri::command]
pub(crate) async fn agent_skill_install_remote(
    window: WebviewWindow,
    repo_url: String,
    ref_name: Option<String>,
    subpath: Option<String>,
    replace: Option<bool>,
    license: Option<String>,
) -> Reply {
    let mut payload = json!({
        "repoUrl": repo_url,
        "replace": replace.unwrap_or(false),
    });
    if let Some(r) = ref_name.filter(|s| !s.trim().is_empty()) {
        payload["ref"] = json!(r);
    }
    if let Some(sub) = subpath.filter(|s| !s.trim().is_empty()) {
        payload["subpath"] = json!(sub);
    }
    if let Some(lic) = license.filter(|s| !s.trim().is_empty()) {
        payload["license"] = json!(lic);
    }
    invoke(
        skill_settings_window(&window)?,
        "skill_install_remote",
        payload,
    )
    .await
}

#[tauri::command]
pub(crate) async fn agent_skills_check_updates(
    window: WebviewWindow,
    ids: Option<Vec<String>>,
    force: Option<bool>,
) -> Reply {
    let mut payload = json!({
        "force": force.unwrap_or(false),
    });
    if let Some(list) = ids {
        payload["ids"] = json!(list);
    }
    invoke(
        skill_settings_window(&window)?,
        "skills_check_updates",
        payload,
    )
    .await
}

#[tauri::command]
pub(crate) async fn agent_skill_sync_upstream(
    window: WebviewWindow,
    id: String,
    force_overwrite_local: Option<bool>,
) -> Reply {
    invoke(
        skill_settings_window(&window)?,
        "skill_sync_upstream",
        json!({
            "id": id,
            "forceOverwriteLocal": force_overwrite_local.unwrap_or(false),
        }),
    )
    .await
}

#[tauri::command]
pub(crate) async fn agent_skills_sync_all_upstream(window: WebviewWindow) -> Reply {
    invoke(
        skill_settings_window(&window)?,
        "skills_sync_all_upstream",
        json!({}),
    )
    .await
}

#[tauri::command]
pub(crate) async fn agent_skill_read_file(
    window: WebviewWindow,
    id: String,
    relative_path: String,
    offset: Option<u64>,
) -> Reply {
    let mut payload = json!({
        "id": id,
        "relativePath": relative_path,
    });
    if let Some(off) = offset {
        payload["offset"] = json!(off);
    }
    invoke(skill_settings_window(&window)?, "skill_read_file", payload).await
}

#[tauri::command]
pub(crate) async fn agent_skill_scaffold(
    window: WebviewWindow,
    id: String,
    name: Option<String>,
    description: String,
    instructions: String,
    include_dirs: Option<Vec<String>>,
    replace: Option<bool>,
) -> Reply {
    let mut payload = json!({
        "id": id,
        "description": description,
        "instructions": instructions,
        "replace": replace.unwrap_or(true),
    });
    if let Some(n) = name.filter(|s| !s.trim().is_empty()) {
        payload["name"] = json!(n);
    }
    if let Some(dirs) = include_dirs {
        payload["includeDirs"] = json!(dirs);
    }
    invoke(skill_settings_window(&window)?, "skill_scaffold", payload).await
}

#[tauri::command]
pub(crate) async fn agent_skill_reveal(
    window: WebviewWindow,
    id: Option<String>,
) -> Result<(), String> {
    let app = skill_settings_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut payload = json!({});
        if let Some(skill_id) = id.filter(|s| !s.trim().is_empty()) {
            payload["id"] = json!(skill_id.trim());
        }
        let raw = app
            .state::<AgentState>()
            .call(&app, "skill_resolve_dir", payload)?;
        let target_str = raw
            .get("path")
            .and_then(|v| v.as_str())
            .ok_or_else(|| protocol_error().to_owned())?;
        let target = std::fs::canonicalize(target_str).map_err(|_| {
            crate::i18n::tr("找不到对应的技能目录。", "Skill directory not found.").to_owned()
        })?;
        if !target.is_dir() {
            return Err(
                crate::i18n::tr("目标路径不是有效目录。", "Target path is not a valid directory.")
                    .into(),
            );
        }
        #[cfg(target_os = "macos")]
        let opened = Command::new("/usr/bin/open")
            .arg(&target)
            .status()
            .is_ok_and(|status| status.success());
        #[cfg(target_os = "windows")]
        let opened = crate::platform::open_app(&target).is_ok();
        opened.then_some(()).ok_or_else(|| {
            if cfg!(target_os = "macos") {
                crate::i18n::tr(
                    "无法在访达中打开该技能目录。",
                    "Unable to open this Skill directory in Finder.",
                )
            } else {
                crate::i18n::tr(
                    "无法在资源管理器中打开该技能目录。",
                    "Unable to open this Skill directory in File Explorer.",
                )
            }
            .into()
        })
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_tool_data_reveal(
    window: WebviewWindow,
    tool_id: String,
    project_id: Option<String>,
) -> Result<(), String> {
    let app = launcher_only(&window)?;
    let trimmed = tool_id.trim().to_owned();
    if trimmed.is_empty() || trimmed.len() > 120 {
        return Err(crate::i18n::tr("工具标识无效。", "Invalid Micro-Tool ID.").into());
    }
    let clean_project_id = project_id
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && s.len() <= 64);
    tauri::async_runtime::spawn_blocking(move || {
        let mut payload = json!({ "toolId": trimmed });
        if let Some(pid) = clean_project_id {
            payload["projectId"] = json!(pid);
        }
        let raw = app.state::<AgentState>().call(
            &app,
            "tool_data_resolve_dir",
            payload,
        )?;
        let target_str = raw
            .get("path")
            .and_then(|v| v.as_str())
            .ok_or_else(|| protocol_error().to_owned())?;
        let target = std::fs::canonicalize(target_str).map_err(|_| {
            crate::i18n::tr(
                "找不到对应的小工具数据目录。",
                "Micro-Tool data directory not found.",
            )
            .to_owned()
        })?;
        if !target.is_dir() {
            return Err(
                crate::i18n::tr("目标路径不是有效目录。", "Target path is not a valid directory.")
                    .into(),
            );
        }
        #[cfg(target_os = "macos")]
        let opened = Command::new("/usr/bin/open")
            .arg(&target)
            .status()
            .is_ok_and(|status| status.success());
        #[cfg(target_os = "windows")]
        let opened = crate::platform::open_app(&target).is_ok();
        opened.then_some(()).ok_or_else(|| {
            if cfg!(target_os = "macos") {
                crate::i18n::tr(
                    "无法在访达中打开该小工具数据目录。",
                    "Unable to open this Micro-Tool data directory in Finder.",
                )
            } else {
                crate::i18n::tr(
                    "无法在资源管理器中打开该小工具数据目录。",
                    "Unable to open this Micro-Tool data directory in File Explorer.",
                )
            }
            .into()
        })
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_tool_source_reveal(
    window: WebviewWindow,
    tool_id: Option<String>,
) -> Result<(), String> {
    let app = launcher_only(&window)?;
    let trimmed = tool_id
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    if let Some(ref id) = trimmed {
        if id.len() > 120 {
            return Err(crate::i18n::tr("工具标识无效。", "Invalid Micro-Tool ID.").into());
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        let payload = match trimmed {
            Some(id) => json!({ "toolId": id }),
            None => json!({}),
        };
        let raw = app
            .state::<AgentState>()
            .call(&app, "tool_source_resolve_dir", payload)?;
        let target_str = raw
            .get("path")
            .and_then(|v| v.as_str())
            .ok_or_else(|| protocol_error().to_owned())?;
        let target = std::fs::canonicalize(target_str).map_err(|_| {
            crate::i18n::tr(
                "找不到对应的小工具源码目录。",
                "Micro-Tool source directory not found.",
            )
            .to_owned()
        })?;
        if !target.is_dir() {
            return Err(
                crate::i18n::tr("目标路径不是有效目录。", "Target path is not a valid directory.")
                    .into(),
            );
        }
        #[cfg(target_os = "macos")]
        let opened = Command::new("/usr/bin/open")
            .arg(&target)
            .status()
            .is_ok_and(|status| status.success());
        #[cfg(target_os = "windows")]
        let opened = crate::platform::open_app(&target).is_ok();
        opened.then_some(()).ok_or_else(|| {
            if cfg!(target_os = "macos") {
                crate::i18n::tr(
                    "无法在访达中打开该小工具源码目录。",
                    "Unable to open this Micro-Tool source directory in Finder.",
                )
            } else {
                crate::i18n::tr(
                    "无法在资源管理器中打开该小工具源码目录。",
                    "Unable to open this Micro-Tool source directory in File Explorer.",
                )
            }
            .into()
        })
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

/// Blind-write handler for `secret_input` approval requests.
/// Writes plaintext directly into OS Keychain inside Rust and forwards ONLY
/// non-secret completion metadata to the Node agent engine (zero secret bytes
/// ever enter the engine, SQLite, or LLM context).
#[tauri::command]
pub(crate) async fn agent_secret_approval_submit(
    window: WebviewWindow,
    approval_id: String,
    values: HashMap<String, String>,
) -> Reply {
    let label = window.label();
    if !matches!(label, "launcher" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL) {
        return Err(crate::i18n::tr(
            "机密信息仅允许在 Keyline 桌面工作台录入。",
            "Secrets can only be entered in the Keyline desktop Workspace.",
        )
        .into());
    }
    let approval_id = approval_id.trim().to_owned();
    if !valid_id(&approval_id) {
        return Err(crate::i18n::tr("审批标识无效。", "Invalid approval ID.").into());
    }
    if values.is_empty() || values.len() > 32 {
        return Err(
            crate::i18n::tr("请填写至少一项机密内容。", "Please enter at least one secret value.")
                .into(),
        );
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let approval = app.state::<AgentState>().call(
            &app,
            "approval_get",
            json!({ "approvalId": approval_id }),
        )?;
        let action_kind = approval
            .get("actionKind")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let status = approval
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if action_kind != "secret_input" {
            return Err(crate::i18n::tr(
                "该审批项不是机密盲填请求。",
                "This approval item is not a blind-write secret request.",
            )
            .into());
        }
        if status != "pending" {
            return Err(crate::i18n::tr(
                "该机密录入请求已处理或已失效。",
                "This secret input request has already been handled or has expired.",
            )
            .into());
        }
        let detail = approval
            .get("detail")
            .and_then(Value::as_object)
            .ok_or_else(|| {
                crate::i18n::tr(
                    "机密请求缺少目标定义。",
                    "Secret request is missing a target definition.",
                )
                .to_owned()
            })?;
        let target = detail
            .get("target")
            .and_then(Value::as_object)
            .ok_or_else(|| {
                crate::i18n::tr(
                    "机密请求缺少写入目标。",
                    "Secret request is missing a write target.",
                )
                .to_owned()
            })?;
        let fields = detail
            .get("fields")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                crate::i18n::tr(
                    "机密请求缺少字段定义。",
                    "Secret request is missing field definitions.",
                )
                .to_owned()
            })?;
        if fields.is_empty() || fields.len() > 16 {
            return Err(crate::i18n::tr(
                "机密请求字段定义无效。",
                "Invalid secret request field definitions.",
            )
            .into());
        }

        struct SubmittedField {
            id: String,
            target_key: String,
            mcp_field_kind: String,
            value: String,
        }

        let mut submitted: Vec<SubmittedField> = Vec::new();
        for field_val in fields {
            let Some(field) = field_val.as_object() else {
                continue;
            };
            let id = field
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or_default();
            if id.is_empty() {
                continue;
            }
            let required = field
                .get("required")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let target_key = field
                .get("targetKey")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(id);
            let mcp_field_kind = field
                .get("mcpFieldKind")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("env");
            let raw_val = values
                .get(id)
                .map(|s| s.trim())
                .unwrap_or_default();
            if raw_val.is_empty() {
                if required {
                    let label = field
                        .get("label")
                        .and_then(Value::as_str)
                        .unwrap_or(id);
                    return Err(if crate::i18n::is_en() {
                        format!("Please enter \"{label}\".")
                    } else {
                        format!("请填写「{label}」。")
                    });
                }
                continue;
            }
            submitted.push(SubmittedField {
                id: id.to_owned(),
                target_key: target_key.to_owned(),
                mcp_field_kind: mcp_field_kind.to_owned(),
                value: raw_val.to_owned(),
            });
        }
        drop(values);

        if submitted.is_empty() {
            return Err(crate::i18n::tr(
                "请至少填写一项机密内容后再保存。",
                "Please enter at least one secret value before saving.",
            )
            .into());
        }

        let target_kind = target
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let saved_field_ids: Vec<String> = submitted.iter().map(|f| f.id.clone()).collect();
        let mut fulfilled = json!({
            "targetKind": target_kind,
            "savedFieldIds": saved_field_ids,
        });

        let mut ephemeral_handle_id: Option<String> = None;

        match target_kind.as_str() {
            "tool_secret" => {
                let tool_slug = target
                    .get("toolSlug")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        crate::i18n::tr("缺少小工具标识。", "Missing Micro-Tool identifier.")
                            .to_owned()
                    })?;
                let project_scope = target.get("projectScope").and_then(Value::as_str);
                for item in &submitted {
                    credentials::tool_secret_set(
                        &app,
                        tool_slug,
                        project_scope,
                        &item.target_key,
                        &item.value,
                    )?;
                }
            }
            "keychain_generic" => {
                let service = target
                    .get("service")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        if cfg!(target_os = "macos") {
                            crate::i18n::tr("缺少钥匙串项目名称。", "Missing Keychain service name.")
                        } else {
                            crate::i18n::tr("缺少系统凭据服务名称。", "Missing credential service name.")
                        }
                        .to_owned()
                    })?;
                let account = target
                    .get("account")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        if cfg!(target_os = "macos") {
                            crate::i18n::tr("缺少钥匙串账户名称。", "Missing Keychain account name.")
                        } else {
                            crate::i18n::tr("缺少系统凭据账户名称。", "Missing credential account name.")
                        }
                        .to_owned()
                    })?;
                let first = submitted.first().ok_or_else(|| {
                    if cfg!(target_os = "macos") {
                        crate::i18n::tr(
                            "请填写要存入钥匙串的密码或令牌。",
                            "Please enter the password or token to save to Keychain.",
                        )
                    } else {
                        crate::i18n::tr(
                            "请填写要存入系统凭据库的密码或令牌。",
                            "Please enter the password or token to save to the system credential store.",
                        )
                    }
                    .to_owned()
                })?;
                credentials::keychain_generic_set(&app, service, account, &first.value)?;
            }
            "mcp_secret" => {
                let server_id = target
                    .get("serverId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        crate::i18n::tr("缺少 MCP 服务标识。", "Missing MCP server ID.").to_owned()
                    })?;
                let mut env_entries: Vec<(String, String)> = Vec::new();
                let mut header_entries: Vec<(String, String)> = Vec::new();
                for item in &submitted {
                    if item.mcp_field_kind == "header" {
                        header_entries.push((item.target_key.clone(), item.value.clone()));
                    } else {
                        env_entries.push((item.target_key.clone(), item.value.clone()));
                    }
                }
                let (env_keys, header_keys) = credentials::mcp_secret_merge_set(
                    &app,
                    server_id,
                    &env_entries,
                    &header_entries,
                )?;
                fulfilled["mcpEnvKeys"] = json!(env_keys);
                fulfilled["mcpHeaderKeys"] = json!(header_keys);
            }
            "connector_secret" => {
                let credential_key = target
                    .get("credentialKey")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        crate::i18n::tr(
                            "缺少连接器凭据标识。",
                            "Missing connector credential key.",
                        )
                        .to_owned()
                    })?;
                let entries: Vec<(String, String)> = submitted
                    .iter()
                    .map(|item| (item.target_key.clone(), item.value.clone()))
                    .collect();
                let updated_keys =
                    credentials::connector_secret_merge_set(&app, credential_key, &entries)?;
                fulfilled["connectorUpdatedKeys"] = json!(updated_keys);
            }
            "ephemeral_secret" => {
                let ttl_secs = target.get("ttlSeconds").and_then(Value::as_u64);
                let run_id = approval
                    .get("runId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let task_id = approval
                    .get("taskId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let root_task_id = approval
                    .get("rootTaskId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let entries: Vec<(String, String, String)> = submitted
                    .iter()
                    .map(|item| (item.id.clone(), item.target_key.clone(), item.value.clone()))
                    .collect();
                let bundle = credentials::ephemeral_secret_write(
                    &entries,
                    ttl_secs,
                    credentials::EphemeralSecretScope {
                        run_id,
                        task_id,
                        root_task_id,
                    },
                )?;
                ephemeral_handle_id = Some(bundle.handle_id.clone());
                fulfilled["ephemeralHandleId"] = json!(bundle.handle_id);
                fulfilled["expiresInSeconds"] = json!(bundle.ttl_secs);
                fulfilled["secretFiles"] = json!(bundle.files);
            }
            _ => {
                return Err(crate::i18n::tr(
                    "不支持的机密写入目标类型。",
                    "Unsupported secret write target type.",
                )
                .into())
            }
        }

        // Explicitly drop all plaintext values before notifying the Node engine.
        drop(submitted);

        let resolve_res = app.state::<AgentState>().call(
            &app,
            "approval_resolve",
            json!({
                "approvalId": approval_id,
                "status": "approved",
                "chosenOptionId": "secret_saved",
                "secretFulfilled": fulfilled,
            }),
        );
        if resolve_res.is_err() {
            if let Some(handle_id) = ephemeral_handle_id.as_deref() {
                credentials::ephemeral_secret_purge(Some(handle_id), None, None, None);
            }
        }
        resolve_res
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

/// Direct 0-Token blind-write command for A2UI micro-tool `prompt_secret` flows.
/// Resolves authoritative tool slug & project scope from engine, then writes directly
/// to OS Keychain in Rust without sending plaintext through Node or A2UI dataModel.
#[tauri::command]
pub(crate) async fn agent_tool_secret_set(
    window: WebviewWindow,
    tool_id: String,
    project_id: Option<String>,
    key: String,
    value: String,
) -> Reply {
    let label = window.label();
    let allowed = matches!(label, "launcher" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL)
        || crate::launcher::pinned::is_pinned_label(label);
    if !allowed {
        return Err(crate::i18n::tr(
            "当前窗口无权写入小工具密钥。",
            "This window does not have permission to save Micro-Tool secrets.",
        )
        .into());
    }
    let tool_id = tool_id.trim().to_owned();
    let key = key.trim().to_owned();
    let clean_value = value.trim().to_owned();
    if tool_id.is_empty() || tool_id.len() > 120 {
        return Err(crate::i18n::tr("工具标识无效。", "Invalid Micro-Tool ID.").into());
    }
    if key.is_empty() || key.len() > 64 {
        return Err(crate::i18n::tr("密钥键名无效。", "Invalid secret key name.").into());
    }
    if clean_value.is_empty() {
        return Err(crate::i18n::tr("密钥内容不能为空。", "Secret value cannot be empty.").into());
    }
    let clean_project_id = project_id
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut payload = json!({ "toolId": tool_id });
        if let Some(pid) = clean_project_id {
            payload["projectId"] = json!(pid);
        }
        let resolved = app.state::<AgentState>().call(
            &app,
            "tool_secret_target_resolve",
            payload,
        )?;
        let allowed_perm = resolved
            .get("hasSecretsPermission")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !allowed_perm {
            return Err(crate::i18n::tr(
                "该小工具未声明 secrets 权限，已拒绝写入密钥。",
                "This Micro-Tool does not declare the secrets permission; writing the secret was denied.",
            )
            .into());
        }
        let slug = resolved
            .get("slug")
            .and_then(Value::as_str)
            .ok_or_else(|| protocol_error().to_owned())?;
        let project_scope = resolved.get("projectScope").and_then(Value::as_str);
        credentials::tool_secret_set(&app, slug, project_scope, &key, &clean_value)?;
        Ok(json!({ "ok": true, "key": key }))
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_tool_secret_delete(
    window: WebviewWindow,
    tool_id: String,
    project_id: Option<String>,
    key: String,
) -> Reply {
    let label = window.label();
    let allowed = matches!(label, "launcher" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL)
        || crate::launcher::pinned::is_pinned_label(label);
    if !allowed {
        return Err(crate::i18n::tr(
            "当前窗口无权删除小工具密钥。",
            "This window does not have permission to delete Micro-Tool secrets.",
        )
        .into());
    }
    let tool_id = tool_id.trim().to_owned();
    let key = key.trim().to_owned();
    if tool_id.is_empty() || tool_id.len() > 120 || key.is_empty() || key.len() > 64 {
        return Err(crate::i18n::tr("参数无效。", "Invalid parameters.").into());
    }
    let clean_project_id = project_id
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut payload = json!({ "toolId": tool_id });
        if let Some(pid) = clean_project_id {
            payload["projectId"] = json!(pid);
        }
        let resolved = app.state::<AgentState>().call(
            &app,
            "tool_secret_target_resolve",
            payload,
        )?;
        let slug = resolved
            .get("slug")
            .and_then(Value::as_str)
            .ok_or_else(|| protocol_error().to_owned())?;
        let project_scope = resolved.get("projectScope").and_then(Value::as_str);
        let deleted = credentials::tool_secret_delete(&app, slug, project_scope, &key)?;
        Ok(json!({ "ok": true, "deleted": deleted, "key": key }))
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_memory_list(window: WebviewWindow) -> Reply {
    invoke(launcher_only(&window)?, "memory_list", json!({})).await
}

#[tauri::command]
pub(crate) async fn agent_memory_graph(window: WebviewWindow) -> Reply {
    invoke(launcher_only(&window)?, "memory_graph", json!({})).await
}

#[tauri::command]
pub(crate) async fn agent_memory_graph_versions(
    window: WebviewWindow,
    id: String,
    version: Option<u64>,
) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&id) {
        return Err(crate::i18n::tr("记忆标识无效。", "Invalid memory ID.").into());
    }
    let mut args = json!({ "id": id });
    if let Some(version) = version {
        args["version"] = json!(version);
    }
    invoke(app, "memory_graph_versions", args).await
}

#[tauri::command]
pub(crate) async fn agent_memory_update(
    window: WebviewWindow,
    scope: String,
    key: String,
    value: String,
) -> Reply {
    invoke(
        launcher_only(&window)?,
        "memory_update",
        json!({ "scope": scope, "key": key, "value": value }),
    )
    .await
}

#[tauri::command]
pub(crate) async fn agent_memory_delete(
    window: WebviewWindow,
    scope: String,
    key: String,
) -> Reply {
    invoke(
        launcher_only(&window)?,
        "memory_delete",
        json!({ "scope": scope, "key": key }),
    )
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DraftAttachmentSliceResponse {
    name: String,
    mime_type: String,
    size: u64,
    offset: u64,
    next_offset: Option<u64>,
    base64: String,
}

fn check_draft_preview_window(window: &WebviewWindow) -> Result<AppHandle, String> {
    if !matches!(
        window.label(),
        "launcher"
            | "context"
            | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
            | crate::launcher::DESKTOP_PET_WINDOW_LABEL
    ) {
        return Err(crate::i18n::tr(
            "当前窗口无权预览待发送附件。",
            "This window does not have permission to preview draft attachments.",
        )
        .into());
    }
    Ok(window.app_handle().clone())
}

#[tauri::command]
pub(crate) async fn agent_draft_attachment_read(
    window: WebviewWindow,
    context_id: String,
    id: String,
    offset: Option<u64>,
    length: Option<usize>,
) -> Result<DraftAttachmentSliceResponse, String> {
    let app = check_draft_preview_window(&window)?;
    if !valid_id(&context_id) || !valid_id(&id) {
        return Err(
            crate::i18n::tr("待发送附件标识无效。", "Invalid draft attachment ID.").into(),
        );
    }
    let start = offset.unwrap_or(0);
    let max_len = length
        .unwrap_or(256 * 1024)
        .clamp(1, MAX_DRAFT_ATTACHMENT_READ_CHUNK);
    // Before a handoff, the context panel owns a live selection, not a draft grant.
    // Resolve only the checked item on that snapshot, without registering unrelated files.
    let attachment = if window.label() == "context" {
        crate::launcher::active_context_for_id(&window, &context_id)
            .and_then(|snapshot| {
                snapshot
                    .selected_image
                    .filter(|image| image.id == id)
                    .map(NativeAttachment::Image)
                    .or_else(|| {
                        snapshot
                            .selected_files
                            .into_iter()
                            .find(|file| file.id == id)
                            .map(NativeAttachment::File)
                    })
            })
            .ok_or_else(|| {
                crate::i18n::tr(
                    "随境附件已失效，请重新选择。",
                    "Context attachment has expired. Please select it again.",
                )
                .to_owned()
            })?
    } else {
        app.state::<AgentState>().attachment(&context_id, &id)?
    };
    tauri::async_runtime::spawn_blocking(move || {
        match attachment {
            NativeAttachment::Image(image) => {
                let total_len = image.bytes.len() as u64;
                let bytes = if start >= total_len {
                    &[][..]
                } else {
                    let begin = start as usize;
                    let end = begin.saturating_add(max_len).min(image.bytes.len());
                    &image.bytes[begin..end]
                };
                let next_offset = start
                    .checked_add(bytes.len() as u64)
                    .filter(|next| *next < total_len);
                Ok(DraftAttachmentSliceResponse {
                    name: image.name,
                    mime_type: image.mime.to_owned(),
                    size: total_len,
                    offset: start,
                    next_offset,
                    base64: STANDARD.encode(bytes),
                })
            }
            NativeAttachment::File(file) => {
                let (bytes, total_len) = file.read_range(start, max_len)?;
                let next_offset = start
                    .checked_add(bytes.len() as u64)
                    .filter(|next| *next < total_len);
                Ok(DraftAttachmentSliceResponse {
                    name: file.name,
                    mime_type: file.mime,
                    size: total_len,
                    offset: start,
                    next_offset,
                    base64: STANDARD.encode(&bytes),
                })
            }
        }
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_draft_attachment_open(
    window: WebviewWindow,
    context_id: String,
    id: String,
    app_path: Option<String>,
) -> Result<(), String> {
    let app = check_draft_preview_window(&window)?;
    if !valid_id(&context_id) || !valid_id(&id) {
        return Err(
            crate::i18n::tr("待发送附件标识无效。", "Invalid draft attachment ID.").into(),
        );
    }
    tauri::async_runtime::spawn_blocking(move || {
        let attachment = app.state::<AgentState>().attachment(&context_id, &id)?;
        let (raw_name, mime_hint) = match &attachment {
            NativeAttachment::Image(img) => (img.name.as_str(), img.mime.to_owned()),
            NativeAttachment::File(file) => (file.name.as_str(), file.mime.clone()),
        };
        let name = files::sanitize_name(raw_name);
        if !is_safe_open_extension(&name) {
            return Err(crate::i18n::tr(
                "出于安全考虑，此类型文件暂不支持直接用系统应用打开。",
                "For security reasons, this file type cannot be opened directly with a system app.",
            )
            .into());
        }
        let dir = std::env::temp_dir()
            .join("keyline-draft-preview")
            .join(&id);
        std::fs::create_dir_all(&dir).map_err(|_| {
            crate::i18n::tr(
                "无法创建临时预览目录。",
                "Unable to create temporary preview directory.",
            )
        })?;
        let target = dir.join(&name);
        let tmp = dir.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
        let stage_res = match attachment {
            NativeAttachment::Image(img) => write_staged_bytes(&tmp, &img.bytes),
            NativeAttachment::File(file) => file.copy_to(&tmp).map(|_| ()),
        };
        if let Err(err) = stage_res {
            let _ = std::fs::remove_file(&tmp);
            return Err(err);
        }
        if std::fs::rename(&tmp, &target).is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err(crate::i18n::tr(
                "无法写入临时预览文件。",
                "Unable to write temporary preview file.",
            )
            .into());
        }
        let mime_opt = (!mime_hint.trim().is_empty()).then_some(mime_hint.as_str());
        open_file_in_system_or_app(&target, mime_opt, app_path.as_deref())
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

fn clipboard_export_dir(bucket: &str, id: &str) -> Result<PathBuf, String> {
    let dir = std::env::temp_dir()
        .join("keyline-clipboard")
        .join(format!("{bucket}-{id}"));
    std::fs::create_dir_all(&dir).map_err(|_| {
        crate::i18n::tr(
            "无法创建剪贴板临时目录。",
            "Unable to create temporary clipboard directory.",
        )
        .to_owned()
    })?;
    Ok(dir)
}

#[tauri::command]
pub(crate) async fn agent_draft_attachment_copy(
    window: WebviewWindow,
    context_id: String,
    id: String,
) -> Result<(), String> {
    let app = check_draft_preview_window(&window)?;
    if !valid_id(&context_id) || !valid_id(&id) {
        return Err(
            crate::i18n::tr("待发送附件标识无效。", "Invalid draft attachment ID.").into(),
        );
    }
    tauri::async_runtime::spawn_blocking(move || {
        let attachment = app.state::<AgentState>().attachment(&context_id, &id)?;
        let raw_name = match &attachment {
            NativeAttachment::Image(img) => img.name.as_str(),
            NativeAttachment::File(file) => file.name.as_str(),
        };
        let name = files::sanitize_name(raw_name);
        let dir = clipboard_export_dir("draft", &id)?;
        let target = dir.join(&name);
        let tmp = dir.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
        match attachment {
            NativeAttachment::Image(img) => write_staged_bytes(&tmp, &img.bytes)?,
            NativeAttachment::File(file) => {
                file.copy_to(&tmp)?;
            }
        }
        if std::fs::rename(&tmp, &target).is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err(crate::i18n::tr(
                "无法准备剪贴板文件。",
                "Unable to prepare clipboard file.",
            )
            .into());
        }
        crate::system_clipboard::write_file_paths(&[target])
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_artifact_get(window: WebviewWindow, id: String) -> Reply {
    let app = launcher_only(&window)?;
    if !valid_id(&id) {
        return Err(crate::i18n::tr("产物标识无效。", "Invalid artifact ID.").into());
    }
    invoke(app, "artifact_get", json!({ "id": id })).await
}

#[tauri::command]
pub(crate) async fn agent_artifact_read(
    window: WebviewWindow,
    id: String,
    offset: Option<usize>,
    length: Option<usize>,
) -> Reply {
    let app = launcher_only(&window)?;
    invoke(
        app,
        "artifact_read",
        json!({ "id": id, "offset": offset, "length": length }),
    )
    .await
}

#[derive(Deserialize)]
struct Artifact {
    name: String,
    #[allow(dead_code)]
    size: u64,
    #[serde(rename = "mimeType", default)]
    mime_type: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolvedArtifact {
    artifact: Artifact,
    path: String,
    root_path: String,
}

const SAFE_OPEN_ARTIFACT_EXTENSIONS: &[&str] = &[
    "mp4", "m4v", "mov", "webm", "ogv", "mkv", "avi", "wmv", "flv", "3gp",
    "mp3", "wav", "m4a", "aac", "ogg", "oga", "opus", "flac", "aif", "aiff", "caf", "weba",
    "png", "jpg", "jpeg", "jfif", "gif", "webp", "avif", "apng", "bmp", "ico", "heic", "heif", "tif", "tiff", "svg",
    "pdf", "txt", "md", "markdown", "mdx", "html", "htm", "json", "csv", "tsv", "xml", "yaml", "yml", "toml", "srt", "vtt", "log",
    "css", "scss", "less", "sql",
    "doc", "docx", "dotx", "odt", "rtf",
    "xls", "xlsx", "xlsm", "xltx", "xlsb", "ods",
    "ppt", "pptx", "ppsx", "potx", "odp",
    "pages", "numbers", "key",
    "psd", "psb", "ai", "eps", "sketch", "fig", "xd", "drawio", "xmind",
    "epub", "eml", "ics", "vcf",
    "zip", "tar", "tgz", "gz",
    "ttf", "otf", "woff", "woff2",
];

fn is_safe_open_extension(name: &str) -> bool {
    let ext = std::path::Path::new(name)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    SAFE_OPEN_ARTIFACT_EXTENSIONS.contains(&ext.as_str())
}

fn open_file_in_system_or_app(
    target: &std::path::Path,
    mime_type: Option<&str>,
    app_path: Option<&str>,
) -> Result<(), String> {
    if let Some(requested_app) = app_path.map(str::trim).filter(|s| !s.is_empty()) {
        return crate::platform::open_file_with_app(target, mime_type, requested_app);
    }
    #[cfg(target_os = "macos")]
    let opened = Command::new("/usr/bin/open")
        .arg(target)
        .status()
        .is_ok_and(|status| status.success());
    #[cfg(target_os = "windows")]
    let opened = crate::platform::open_app(target).is_ok();
    opened.then_some(()).ok_or_else(|| {
        crate::i18n::tr(
            "无法使用系统应用打开该文件。",
            "Unable to open this file with a system app.",
        )
        .into()
    })
}

fn stage_artifact_preview_file(app: &AppHandle, id: &str) -> Result<(Artifact, String, PathBuf), String> {
    let (artifact, blob_path) = resolve_artifact_target_blocking(app, id)?;
    let name = files::sanitize_name(&artifact.name);
    let dir = std::env::temp_dir().join("keyline-artifact-preview").join(id);
    std::fs::create_dir_all(&dir).map_err(|_| {
        crate::i18n::tr(
            "无法创建临时预览目录。",
            "Unable to create temporary preview directory.",
        )
    })?;
    let target = dir.join(&name);
    let reuse = (|| -> bool {
        let Ok(src_meta) = std::fs::metadata(&blob_path) else {
            return false;
        };
        let Ok(dst_meta) = std::fs::symlink_metadata(&target) else {
            return false;
        };
        if !dst_meta.is_file() || dst_meta.file_type().is_symlink() {
            return false;
        }
        if dst_meta.len() != src_meta.len() {
            return false;
        }
        match (dst_meta.modified(), src_meta.modified()) {
            (Ok(dst_t), Ok(src_t)) => dst_t >= src_t,
            _ => false,
        }
    })();
    if !reuse {
        let tmp = dir.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
        let copy_ok = (|| -> std::io::Result<()> {
            let mut src = std::fs::File::open(&blob_path)?;
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut dst = opts.open(&tmp)?;
            std::io::copy(&mut src, &mut dst)?;
            Ok(())
        })();
        if copy_ok.is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err(crate::i18n::tr(
                "无法写入临时预览文件。",
                "Unable to write temporary preview file.",
            )
            .into());
        }
        if std::fs::rename(&tmp, &target).is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err(crate::i18n::tr(
                "无法写入临时预览文件。",
                "Unable to write temporary preview file.",
            )
            .into());
        }
    }
    Ok((artifact, name, target))
}

const LEGACY_HTML_PREVIEW_MAX_INPUT_BYTES: u64 = 32 * 1024 * 1024;
#[cfg(target_os = "macos")]
const LEGACY_HTML_PREVIEW_MAX_OUTPUT_BYTES: usize = 8 * 1024 * 1024;

fn convert_legacy_doc_to_html_blocking(path: &std::path::Path, ext: &str) -> Result<String, String> {
    let format = match ext {
        "doc" => "doc",
        "webarchive" => "webarchive",
        _ => {
            return Err(crate::i18n::tr(
                "不支持对该文件类型执行旧版文档转换。",
                "Legacy document conversion is not supported for this file type.",
            )
            .into())
        }
    };
    let meta = std::fs::metadata(path).map_err(|_| {
        crate::i18n::tr("找不到要预览的文件。", "File to preview not found.").to_owned()
    })?;
    if !meta.is_file() || meta.len() > LEGACY_HTML_PREVIEW_MAX_INPUT_BYTES {
        return Err(crate::i18n::tr(
            "文件过大或不可读，请用系统应用打开查看。",
            "File is too large or unreadable. Please open it with a system app.",
        )
        .into());
    }
    #[cfg(target_os = "macos")]
    {
        let output = Command::new("/usr/bin/textutil")
            .args(["-format", format, "-convert", "html", "-encoding", "UTF-8", "-stdout"])
            .arg(path)
            .output()
            .map_err(|_| {
                crate::i18n::tr(
                    "无法调用系统文档转换工具。",
                    "Unable to run the system document conversion tool.",
                )
                .to_owned()
            })?;
        if !output.status.success() || output.stdout.is_empty() {
            return Err(crate::i18n::tr(
                "系统无法转换此旧版文档，请用系统应用打开查看。",
                "The system could not convert this legacy document. Please open it with a system app.",
            )
            .into());
        }
        if output.stdout.len() > LEGACY_HTML_PREVIEW_MAX_OUTPUT_BYTES {
            return Err(crate::i18n::tr(
                "转换后的预览内容过大，请用系统应用打开查看。",
                "Converted preview is too large. Please open the file with a system app.",
            )
            .into());
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = format;
        Err(crate::i18n::tr(
            "当前系统暂不支持旧版 .doc 内置转换，请用系统应用打开查看。",
            "Built-in conversion for legacy .doc files is not supported on this platform yet. Please open the file with a system app.",
        )
        .into())
    }
}

fn resolve_artifact_target_blocking(app: &AppHandle, id: &str) -> Result<(Artifact, PathBuf), String> {
    if !valid_id(id) {
        return Err(crate::i18n::tr("产物标识无效。", "Invalid artifact ID.").into());
    }
    let raw = app
        .state::<AgentState>()
        .call(app, "artifact_resolve", json!({ "id": id }))?;
    let resolved: ResolvedArtifact =
        serde_json::from_value(raw).map_err(|_| protocol_error().to_owned())?;
    let expected_data_dir = std::fs::canonicalize(data_directory(app)?).map_err(|_| {
        crate::i18n::tr("找不到 Agent 数据目录。", "Agent data directory not found.").to_owned()
    })?;
    let canonical_root = std::fs::canonicalize(&resolved.root_path).map_err(|_| {
        crate::i18n::tr(
            "找不到产物存储根目录。",
            "Artifact storage root directory not found.",
        )
        .to_owned()
    })?;
    let canonical_target = std::fs::canonicalize(&resolved.path).map_err(|_| {
        crate::i18n::tr("找不到对应的产物文件。", "Artifact file not found.").to_owned()
    })?;
    if !canonical_target.is_file()
        || !canonical_target.starts_with(&expected_data_dir)
        || !canonical_target.starts_with(&canonical_root)
    {
        return Err(crate::i18n::tr(
            "安全校验失败：产物路径超出数据目录范围。",
            "Security check failed: artifact path is outside the data directory.",
        )
        .into());
    }
    Ok((resolved.artifact, canonical_target))
}

#[tauri::command]
pub(crate) async fn agent_artifact_save(
    window: WebviewWindow,
    state: State<'_, files::FileSaveState>,
    id: String,
) -> Result<bool, String> {
    let app = launcher_only(&window)?;
    let resolve_app = app.clone();
    let resolve_id = id.clone();
    let (artifact, blob_path) = tauri::async_runtime::spawn_blocking(move || {
        resolve_artifact_target_blocking(&resolve_app, &resolve_id)
    })
    .await
    .map_err(|_| worker_error().to_owned())??;
    let slot = files::window_slot(window.label()).ok_or_else(|| {
        crate::i18n::tr("当前窗口无法保存文件。", "Files cannot be saved from this window.")
    })?;
    let _dialog = state.begin(slot)?;
    let name = files::sanitize_name(&artifact.name);
    let destination = tauri::async_runtime::spawn_blocking(move || {
        files::save_file(
            &window,
            crate::i18n::tr("保存 Agent 产物", "Save Agent Artifact"),
            name,
        )
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("无法打开文件保存对话框。", "Unable to open the save file dialog.")
    })??;
    let Some(path) = destination else {
        return Ok(false);
    };
    tauri::async_runtime::spawn_blocking(move || {
        files::copy_export(&blob_path, &path)?;
        Ok(true)
    })
    .await
    .map_err(|_| worker_error())?
}

#[tauri::command]
pub(crate) async fn agent_file_list_open_apps(
    app: AppHandle,
    window: WebviewWindow,
    file_name: String,
    mime_type: Option<String>,
    scope: Option<String>,
    agent_id: Option<String>,
    task_id: Option<String>,
    org_id: Option<String>,
    project_id: Option<String>,
    root_key: Option<String>,
    root_path: Option<String>,
    relative_path: Option<String>,
) -> Result<crate::platform::FileOpenAppsResponse, String> {
    check_draft_preview_window(&window)?;
    let allow_workspace_resolve = launcher_only(&window).is_ok();
    let clean_name = files::sanitize_name(&file_name);
    tauri::async_runtime::spawn_blocking(move || {
        if !is_safe_open_extension(&clean_name) {
            return crate::platform::FileOpenAppsResponse {
                apps: Vec::new(),
                file_manager_icon: crate::platform::file_manager_icon(),
            };
        }
        let resolved_path = if allow_workspace_resolve {
            match (scope.as_deref(), relative_path.as_deref()) {
                (Some(sc), Some(rel)) if !sc.trim().is_empty() && !rel.trim().is_empty() => {
                    resolve_workspace_target_blocking(
                        &app,
                        sc,
                        agent_id.as_deref(),
                        task_id.as_deref(),
                        org_id.as_deref(),
                        project_id.as_deref(),
                        root_key.as_deref(),
                        root_path.as_deref(),
                        Some(rel),
                    )
                    .ok()
                    .and_then(|(meta, path)| (!meta.is_dir && path.is_file()).then_some(path))
                }
                _ => None,
            }
        } else {
            None
        };
        crate::platform::list_open_apps_for_file(
            resolved_path.as_deref(),
            &clean_name,
            mime_type.as_deref(),
        )
    })
    .await
    .map_err(|_| worker_error().to_owned())
}

#[tauri::command]
pub(crate) async fn agent_artifact_open(
    window: WebviewWindow,
    id: String,
    app_path: Option<String>,
) -> Result<(), String> {
    let app = launcher_only(&window)?;
    if !valid_id(&id) {
        return Err(crate::i18n::tr("附件标识无效。", "Invalid attachment ID.").into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (artifact, name, target) = stage_artifact_preview_file(&app, &id)?;
        if !is_safe_open_extension(&name) {
            return Err(crate::i18n::tr(
                "出于安全考虑，此类型文件请先保存后再手动处理。",
                "For security reasons, please save this file first before handling it manually.",
            )
            .into());
        }
        let mime_opt = (!artifact.mime_type.trim().is_empty()).then_some(artifact.mime_type.as_str());
        open_file_in_system_or_app(&target, mime_opt, app_path.as_deref())
    })
    .await
    .map_err(|_| worker_error())?
}

#[tauri::command]
pub(crate) async fn agent_artifact_reveal(window: WebviewWindow, id: String) -> Result<(), String> {
    let app = launcher_only(&window)?;
    if !valid_id(&id) {
        return Err(crate::i18n::tr("附件标识无效。", "Invalid attachment ID.").into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (_artifact, _name, target) = stage_artifact_preview_file(&app, &id)?;
        crate::platform::reveal_path(&target)
    })
    .await
    .map_err(|_| worker_error())?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MatterDocExport {
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    doc_key: String,
    #[serde(default)]
    format: String,
    #[serde(default)]
    content: String,
}

fn valid_doc_id(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 128
        && !trimmed.contains("..")
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'-' | b'_' | b'.'))
}

fn doc_format_extension(format: &str) -> &'static str {
    match format.trim().to_ascii_lowercase().as_str() {
        "json" => ".json",
        "text" => ".txt",
        _ => ".md",
    }
}

fn doc_format_mime_type(format: &str) -> &'static str {
    match format.trim().to_ascii_lowercase().as_str() {
        "json" => "application/json",
        "text" => "text/plain",
        _ => "text/markdown",
    }
}

fn doc_export_filename(title: &str, doc_key: &str, format: &str) -> String {
    let ext = doc_format_extension(format);
    let raw_base = if !title.trim().is_empty() {
        title.trim()
    } else if !doc_key.trim().is_empty() {
        doc_key.trim()
    } else {
        "document"
    };
    let sanitized = files::sanitize_name(raw_base);
    let lower = sanitized.to_ascii_lowercase();
    let has_matching_ext = match ext {
        ".md" => lower.ends_with(".md") || lower.ends_with(".markdown"),
        ".json" => lower.ends_with(".json"),
        ".txt" => lower.ends_with(".txt"),
        _ => false,
    };
    if has_matching_ext {
        sanitized
    } else {
        files::sanitize_name(&format!("{sanitized}{ext}"))
    }
}

fn fetch_matter_doc_blocking(
    app: &AppHandle,
    id: &str,
    root_task_id: Option<&str>,
) -> Result<(MatterDocExport, String), String> {
    let clean_id = id.trim();
    if !valid_doc_id(clean_id) {
        return Err(crate::i18n::tr("文档标识无效。", "Invalid document ID.").into());
    }
    let mut args = json!({ "id": clean_id });
    if let Some(root_id) = root_task_id.map(str::trim).filter(|s| !s.is_empty()) {
        if !valid_doc_id(root_id) {
            return Err(crate::i18n::tr("任务标识无效。", "Invalid task ID.").into());
        }
        args["rootTaskId"] = json!(root_id);
    }
    let raw = app.state::<AgentState>().call(app, "doc_get", args)?;
    if raw.is_null() {
        return Err(crate::i18n::tr("找不到对应的任务文档。", "Document not found.").into());
    }
    let doc: MatterDocExport =
        serde_json::from_value(raw).map_err(|_| protocol_error().to_owned())?;
    let name = doc_export_filename(&doc.title, &doc.doc_key, &doc.format);
    Ok((doc, name))
}

fn stage_matter_doc_file(
    app: &AppHandle,
    id: &str,
    root_task_id: Option<&str>,
) -> Result<(MatterDocExport, String, PathBuf), String> {
    let (doc, name) = fetch_matter_doc_blocking(app, id, root_task_id)?;
    let safe_dir_id: String = doc
        .id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') { c } else { '_' })
        .collect();
    let dir = std::env::temp_dir()
        .join("keyline-doc-preview")
        .join(if safe_dir_id.is_empty() { "doc" } else { &safe_dir_id });
    std::fs::create_dir_all(&dir).map_err(|_| {
        crate::i18n::tr(
            "无法创建临时文档目录。",
            "Unable to create temporary document directory.",
        )
    })?;
    let target = dir.join(&name);
    let bytes = doc.content.as_bytes();
    let reuse = (|| -> bool {
        let Ok(dst_meta) = std::fs::symlink_metadata(&target) else {
            return false;
        };
        if !dst_meta.is_file() || dst_meta.file_type().is_symlink() {
            return false;
        }
        if dst_meta.len() != bytes.len() as u64 {
            return false;
        }
        std::fs::read(&target).ok().as_deref() == Some(bytes)
    })();
    if !reuse {
        let tmp = dir.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
        let write_ok = (|| -> std::io::Result<()> {
            use std::io::Write;
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut dst = opts.open(&tmp)?;
            dst.write_all(bytes)?;
            dst.flush()?;
            Ok(())
        })();
        if write_ok.is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err(crate::i18n::tr(
                "无法写入临时文档文件。",
                "Unable to write temporary document file.",
            )
            .into());
        }
        if std::fs::rename(&tmp, &target).is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err(crate::i18n::tr(
                "无法写入临时文档文件。",
                "Unable to write temporary document file.",
            )
            .into());
        }
    }
    Ok((doc, name, target))
}

#[tauri::command]
pub(crate) async fn agent_doc_open(
    window: WebviewWindow,
    id: String,
    root_task_id: Option<String>,
    app_path: Option<String>,
) -> Result<(), String> {
    let app = launcher_only(&window)?;
    if !valid_doc_id(&id) {
        return Err(crate::i18n::tr("文档标识无效。", "Invalid document ID.").into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (doc, name, target) = stage_matter_doc_file(&app, &id, root_task_id.as_deref())?;
        if !is_safe_open_extension(&name) {
            return Err(crate::i18n::tr(
                "出于安全考虑，此类型文件请先保存后再手动处理。",
                "For security reasons, please save this file first before handling it manually.",
            )
            .into());
        }
        let mime = doc_format_mime_type(&doc.format);
        open_file_in_system_or_app(&target, Some(mime), app_path.as_deref())
    })
    .await
    .map_err(|_| worker_error())?
}

#[tauri::command]
pub(crate) async fn agent_doc_reveal(
    window: WebviewWindow,
    id: String,
    root_task_id: Option<String>,
) -> Result<(), String> {
    let app = launcher_only(&window)?;
    if !valid_doc_id(&id) {
        return Err(crate::i18n::tr("文档标识无效。", "Invalid document ID.").into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (_doc, _name, target) = stage_matter_doc_file(&app, &id, root_task_id.as_deref())?;
        crate::platform::reveal_path(&target)
    })
    .await
    .map_err(|_| worker_error())?
}

#[tauri::command]
pub(crate) async fn agent_doc_save(
    window: WebviewWindow,
    state: State<'_, files::FileSaveState>,
    id: String,
    root_task_id: Option<String>,
) -> Result<bool, String> {
    let app = launcher_only(&window)?;
    if !valid_doc_id(&id) {
        return Err(crate::i18n::tr("文档标识无效。", "Invalid document ID.").into());
    }
    let resolve_app = app.clone();
    let resolve_id = id.clone();
    let resolve_root = root_task_id.clone();
    let (doc, name) = tauri::async_runtime::spawn_blocking(move || {
        fetch_matter_doc_blocking(&resolve_app, &resolve_id, resolve_root.as_deref())
    })
    .await
    .map_err(|_| worker_error().to_owned())??;
    let slot = files::window_slot(window.label()).ok_or_else(|| {
        crate::i18n::tr("当前窗口无法保存文件。", "Files cannot be saved from this window.")
    })?;
    let _dialog = state.begin(slot)?;
    let destination = tauri::async_runtime::spawn_blocking(move || {
        files::save_file(
            &window,
            crate::i18n::tr("保存任务文档", "Save Document"),
            name,
        )
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("无法打开文件保存对话框。", "Unable to open the save file dialog.")
    })??;
    let Some(path) = destination else {
        return Ok(false);
    };
    tauri::async_runtime::spawn_blocking(move || {
        files::write_export(&path, doc.content.as_bytes())?;
        Ok(true)
    })
    .await
    .map_err(|_| worker_error())?
}

#[tauri::command]
pub(crate) async fn agent_artifact_copy_file(
    window: WebviewWindow,
    id: String,
) -> Result<(), String> {
    let app = launcher_only(&window)?;
    if !valid_id(&id) {
        return Err(crate::i18n::tr("附件标识无效。", "Invalid attachment ID.").into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (artifact, blob_path) = resolve_artifact_target_blocking(&app, &id)?;
        let name = files::sanitize_name(&artifact.name);
        let dir = clipboard_export_dir("artifact", &id)?;
        let target = dir.join(&name);
        let reuse = (|| -> bool {
            let Ok(src_meta) = std::fs::metadata(&blob_path) else {
                return false;
            };
            let Ok(dst_meta) = std::fs::symlink_metadata(&target) else {
                return false;
            };
            if !dst_meta.is_file() || dst_meta.file_type().is_symlink() {
                return false;
            }
            if dst_meta.len() != src_meta.len() {
                return false;
            }
            match (dst_meta.modified(), src_meta.modified()) {
                (Ok(dst_t), Ok(src_t)) => dst_t >= src_t,
                _ => false,
            }
        })();
        if !reuse {
            let tmp = dir.join(format!(".tmp-{}", uuid::Uuid::new_v4()));
            if std::fs::copy(&blob_path, &tmp).is_err() {
                let _ = std::fs::remove_file(&tmp);
                return Err(crate::i18n::tr(
                    "无法准备剪贴板文件。",
                    "Unable to prepare clipboard file.",
                )
                .into());
            }
            if std::fs::rename(&tmp, &target).is_err() {
                let _ = std::fs::remove_file(&tmp);
                return Err(crate::i18n::tr(
                    "无法准备剪贴板文件。",
                    "Unable to prepare clipboard file.",
                )
                .into());
            }
        }
        crate::system_clipboard::write_file_paths(&[target])
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_artifact_preview_html(
    window: WebviewWindow,
    id: String,
) -> Result<String, String> {
    let app = launcher_only(&window)?;
    if !valid_id(&id) {
        return Err(crate::i18n::tr("附件标识无效。", "Invalid attachment ID.").into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (artifact, blob_path) = resolve_artifact_target_blocking(&app, &id)?;
        let name = files::sanitize_name(&artifact.name);
        let ext = std::path::Path::new(&name)
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        convert_legacy_doc_to_html_blocking(&blob_path, &ext)
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

fn is_safe_protocol_mime(mime: &str) -> bool {
    mime == "application/pdf"
        || mime.starts_with("video/")
        || mime.starts_with("audio/")
        || mime.starts_with("image/")
}

fn resolve_artifact_mime(name: &str, declared: &str) -> String {
    let clean = declared
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if is_safe_protocol_mime(&clean) {
        return clean;
    }
    let ext = std::path::Path::new(name)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "ogv" => "video/ogg",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "wmv" => "video/x-ms-wmv",
        "flv" => "video/x-flv",
        "3gp" => "video/3gpp",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" | "oga" => "audio/ogg",
        "opus" => "audio/opus",
        "flac" => "audio/flac",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "heic" => "image/heic",
        "heif" => "image/heif",
        "tif" | "tiff" => "image/tiff",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
    .to_owned()
}

fn valid_artifact_uri(uri: &tauri::http::Uri) -> bool {
    if uri.port_u16().is_some() {
        return false;
    }
    matches!(
        (uri.scheme_str(), uri.host()),
        (Some(ARTIFACT_SCHEME), Some("localhost"))
            | (Some("http" | "https"), Some("keyline-artifact.localhost"))
    )
}

/// Parses an RFC 9110 single byte-range header (e.g. `bytes=0-1`, `bytes=100-`, `bytes=-500`).
/// Returns `Ok(Some((start, end_inclusive)))`, `Ok(None)` when absent, or `Err(())` for invalid/unsatisfiable ranges.
fn parse_byte_range(raw: Option<&str>, total_len: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(header_val) = raw.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    if total_len == 0 {
        return Err(());
    }
    let Some(spec) = header_val.strip_prefix("bytes=") else {
        return Err(());
    };
    // Take first range if multiple were sent
    let first = spec.split(',').next().unwrap_or("").trim();
    let Some((start_s, end_s)) = first.split_once('-') else {
        return Err(());
    };
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let start = total_len.saturating_sub(suffix);
        return Ok(Some((start, total_len - 1)));
    }
    let start: u64 = start_s.parse().map_err(|_| ())?;
    if start >= total_len {
        return Err(());
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        let parsed: u64 = end_s.parse().map_err(|_| ())?;
        parsed.min(total_len - 1)
    };
    if end < start {
        return Err(());
    }
    Ok(Some((start, end)))
}

fn resolve_cached_artifact_path(app: &AppHandle, id: &str) -> Result<CachedArtifactPath, StatusCode> {
    let state = app.state::<AgentState>();
    if let Ok(mut cache) = state.artifact_path_cache.lock() {
        if let Some(pos) = cache.iter().position(|item| item.id == id) {
            let entry = cache.remove(pos).unwrap();
            if entry.path.is_file() {
                cache.push_back(entry.clone());
                return Ok(entry);
            }
        }
    }

    let (meta, path) = resolve_artifact_target_blocking(app, id).map_err(|_| StatusCode::NOT_FOUND)?;
    let entry = CachedArtifactPath {
        id: id.to_owned(),
        mime_type: resolve_artifact_mime(&meta.name, &meta.mime_type),
        path,
    };

    if let Ok(mut cache) = state.artifact_path_cache.lock() {
        cache.retain(|item| item.id != id);
        cache.push_back(entry.clone());
        while cache.len() > ARTIFACT_PATH_CACHE_MAX_ENTRIES {
            cache.pop_front();
        }
    }
    Ok(entry)
}

fn serve_disk_file_response(
    method: &Method,
    target: &std::path::Path,
    mime_type: &str,
    range_header: Option<&str>,
    cache_control: &str,
) -> Response<Vec<u8>> {
    let Ok(mut file) = fs::File::open(target) else {
        return empty_protocol_response(StatusCode::NOT_FOUND);
    };
    let Ok(meta) = file.metadata() else {
        return empty_protocol_response(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let total_len = meta.len();
    let svg_csp = (mime_type == "image/svg+xml")
        .then_some("default-src 'none'; style-src 'unsafe-inline'");

    match parse_byte_range(range_header, total_len) {
        Ok(Some((start, raw_end))) => {
            let end = raw_end.min(start.saturating_add(STREAM_MAX_RANGE_CHUNK - 1));
            let chunk_len_u64 = end - start + 1;
            let Ok(chunk_len) = usize::try_from(chunk_len_u64) else {
                return empty_protocol_response(StatusCode::PAYLOAD_TOO_LARGE);
            };
            let body = if *method == Method::HEAD {
                Vec::new()
            } else {
                if file.seek(SeekFrom::Start(start)).is_err() {
                    return empty_protocol_response(StatusCode::INTERNAL_SERVER_ERROR);
                }
                let mut buf = vec![0u8; chunk_len];
                if file.read_exact(&mut buf).is_err() {
                    return empty_protocol_response(StatusCode::INTERNAL_SERVER_ERROR);
                }
                buf
            };
            let mut builder = Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, mime_type)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{total_len}"))
                .header(header::CONTENT_LENGTH, chunk_len.to_string())
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .header(header::CACHE_CONTROL, cache_control)
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
            if let Some(csp) = svg_csp {
                builder = builder.header(header::CONTENT_SECURITY_POLICY, csp);
            }
            builder
                .body(body)
                .unwrap_or_else(|_| empty_protocol_response(StatusCode::INTERNAL_SERVER_ERROR))
        }
        Ok(None) => {
            if total_len > STREAM_MAX_FULL_BYTES && *method != Method::HEAD {
                return empty_protocol_response(StatusCode::PAYLOAD_TOO_LARGE);
            }
            let body = if *method == Method::HEAD {
                Vec::new()
            } else {
                let Ok(cap) = usize::try_from(total_len) else {
                    return empty_protocol_response(StatusCode::PAYLOAD_TOO_LARGE);
                };
                let mut buf = Vec::with_capacity(cap);
                if file.read_to_end(&mut buf).is_err() {
                    return empty_protocol_response(StatusCode::INTERNAL_SERVER_ERROR);
                }
                buf
            };
            let mut builder = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime_type)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_LENGTH, total_len.to_string())
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .header(header::CACHE_CONTROL, cache_control)
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
            if let Some(csp) = svg_csp {
                builder = builder.header(header::CONTENT_SECURITY_POLICY, csp);
            }
            builder
                .body(body)
                .unwrap_or_else(|_| empty_protocol_response(StatusCode::INTERNAL_SERVER_ERROR))
        }
        Err(()) => Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
            .header(header::CONTENT_LENGTH, "0")
            .body(Vec::new())
            .unwrap_or_else(|_| empty_protocol_response(StatusCode::RANGE_NOT_SATISFIABLE)),
    }
}

fn empty_protocol_response(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_LENGTH, "0")
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceResolvedTarget {
    path: String,
    root_path: String,
    name: String,
    is_dir: bool,
    #[allow(dead_code)]
    size: u64,
    #[serde(default)]
    mime_type: String,
}

#[derive(Debug, PartialEq, Eq)]
struct WorkspaceStreamQuery {
    scope: String,
    agent_id: Option<String>,
    task_id: Option<String>,
    org_id: Option<String>,
    project_id: Option<String>,
    root_key: Option<String>,
    root_path: Option<String>,
    relative_path: String,
}

fn parse_workspace_stream_query(uri: &tauri::http::Uri) -> Option<WorkspaceStreamQuery> {
    let path = uri.path();
    if !path.starts_with("/_ws/") && !path.starts_with("/_ws_poster/") {
        return None;
    }
    let parsed = tauri::Url::parse(&uri.to_string()).ok()?;
    let mut scope = String::new();
    let mut agent_id = None;
    let mut task_id = None;
    let mut org_id = None;
    let mut project_id = None;
    let mut root_key = None;
    let mut root_path = None;
    let mut relative_path = String::new();
    for (k, v) in parsed.query_pairs() {
        let val = v.into_owned();
        if val.is_empty() {
            continue;
        }
        match k.as_ref() {
            "scope" => scope = val,
            "agentId" => agent_id = Some(val),
            "taskId" => task_id = Some(val),
            "orgId" => org_id = Some(val),
            "projectId" => project_id = Some(val),
            "rootKey" => root_key = Some(val),
            "rootPath" => root_path = Some(val),
            "path" => relative_path = val,
            _ => {}
        }
    }
    if !matches!(scope.as_str(), "agent" | "matter" | "org" | "project" | "local")
        || relative_path.trim().is_empty()
    {
        return None;
    }
    if scope == "local" && root_path.as_deref().map(str::trim).unwrap_or("").is_empty() {
        return None;
    }
    Some(WorkspaceStreamQuery {
        scope,
        agent_id,
        task_id,
        org_id,
        project_id,
        root_key,
        root_path,
        relative_path,
    })
}

fn resolve_workspace_target_blocking(
    app: &AppHandle,
    scope: &str,
    agent_id: Option<&str>,
    task_id: Option<&str>,
    org_id: Option<&str>,
    project_id: Option<&str>,
    root_key: Option<&str>,
    root_path: Option<&str>,
    relative_path: Option<&str>,
) -> Result<(WorkspaceResolvedTarget, PathBuf), String> {
    if !matches!(scope, "agent" | "matter" | "org" | "project" | "local") {
        return Err(crate::i18n::tr("无效的工作区范围。", "Invalid workspace scope.").into());
    }
    let mut payload = json!({ "scope": scope });
    if let Some(id) = agent_id.filter(|s| !s.trim().is_empty()) {
        payload["agentId"] = json!(id.trim());
    }
    if let Some(id) = task_id.filter(|s| !s.trim().is_empty()) {
        payload["taskId"] = json!(id.trim());
    }
    if let Some(id) = org_id.filter(|s| !s.trim().is_empty()) {
        payload["orgId"] = json!(id.trim());
    }
    if let Some(id) = project_id.filter(|s| !s.trim().is_empty()) {
        payload["projectId"] = json!(id.trim());
    }
    if let Some(key) = root_key.filter(|s| !s.trim().is_empty()) {
        payload["rootKey"] = json!(key.trim());
    }
    if let Some(rp) = root_path.filter(|s| !s.trim().is_empty()) {
        payload["rootPath"] = json!(rp.trim());
    }
    if let Some(rel) = relative_path.filter(|s| !s.trim().is_empty()) {
        payload["relativePath"] = json!(rel.trim());
    }
    let raw = app
        .state::<AgentState>()
        .call(app, "workspace_file_resolve", payload)?;
    let resolved: WorkspaceResolvedTarget =
        serde_json::from_value(raw).map_err(|_| protocol_error().to_owned())?;
    let canonical_root = std::fs::canonicalize(&resolved.root_path).map_err(|_| {
        crate::i18n::tr(
            "找不到对应的工作区根目录。",
            "Workspace root directory not found.",
        )
        .to_owned()
    })?;
    let canonical_target = std::fs::canonicalize(&resolved.path).map_err(|_| {
        crate::i18n::tr(
            "找不到对应的工作区文件或目录。",
            "Workspace file or directory not found.",
        )
        .to_owned()
    })?;
    if !canonical_root.is_dir() || (scope != "local" && !canonical_target.starts_with(&canonical_root)) {
        return Err(crate::i18n::tr(
            "安全校验失败：目标路径超出工作区范围。",
            "Security check failed: target path is outside the workspace.",
        )
        .into());
    }
    Ok((resolved, canonical_target))
}

#[tauri::command]
pub(crate) async fn agent_workspace_reveal(
    app: AppHandle,
    window: WebviewWindow,
    scope: String,
    agent_id: Option<String>,
    task_id: Option<String>,
    org_id: Option<String>,
    project_id: Option<String>,
    root_key: Option<String>,
    root_path: Option<String>,
    relative_path: Option<String>,
) -> Result<(), String> {
    launcher_only(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (_resolved, target) = resolve_workspace_target_blocking(
            &app,
            &scope,
            agent_id.as_deref(),
            task_id.as_deref(),
            org_id.as_deref(),
            project_id.as_deref(),
            root_key.as_deref(),
            root_path.as_deref(),
            relative_path.as_deref(),
        )?;
        #[cfg(target_os = "macos")]
        let opened = {
            let mut cmd = Command::new("/usr/bin/open");
            if !target.is_dir() {
                cmd.arg("-R");
            }
            cmd.arg(&target).status().is_ok_and(|status| status.success())
        };
        #[cfg(target_os = "windows")]
        let opened = if target.is_dir() {
            crate::platform::open_app(&target).is_ok()
        } else {
            crate::platform::reveal_path(&target).is_ok()
        };
        opened.then_some(()).ok_or_else(|| {
            if cfg!(target_os = "macos") {
                crate::i18n::tr("无法在访达中打开该路径。", "Unable to reveal this path in Finder.")
            } else {
                crate::i18n::tr(
                    "无法在资源管理器中定位该路径。",
                    "Unable to reveal this path in File Explorer.",
                )
            }
            .into()
        })
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_workspace_trash(
    app: AppHandle,
    window: WebviewWindow,
    scope: String,
    agent_id: Option<String>,
    task_id: Option<String>,
    org_id: Option<String>,
    project_id: Option<String>,
    root_key: Option<String>,
    root_path: Option<String>,
    relative_path: String,
) -> Result<(), String> {
    launcher_only(&window)?;
    if relative_path.trim().is_empty() {
        return Err(crate::i18n::tr(
            "不能删除当前根目录本身。",
            "Cannot delete the active root folder itself.",
        )
        .into());
    }
    if !matches!(scope.as_str(), "agent" | "matter" | "org" | "project" | "local") {
        return Err(crate::i18n::tr("无效的工作区范围。", "Invalid workspace scope.").into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut payload = json!({
            "scope": scope,
            "relativePath": relative_path.trim(),
            "noFollowLeaf": true,
        });
        if let Some(id) = agent_id.as_deref().filter(|s| !s.trim().is_empty()) {
            payload["agentId"] = json!(id.trim());
        }
        if let Some(id) = task_id.as_deref().filter(|s| !s.trim().is_empty()) {
            payload["taskId"] = json!(id.trim());
        }
        if let Some(id) = org_id.as_deref().filter(|s| !s.trim().is_empty()) {
            payload["orgId"] = json!(id.trim());
        }
        if let Some(id) = project_id.as_deref().filter(|s| !s.trim().is_empty()) {
            payload["projectId"] = json!(id.trim());
        }
        if let Some(key) = root_key.as_deref().filter(|s| !s.trim().is_empty()) {
            payload["rootKey"] = json!(key.trim());
        }
        if let Some(rp) = root_path.as_deref().filter(|s| !s.trim().is_empty()) {
            payload["rootPath"] = json!(rp.trim());
        }
        let raw = app
            .state::<AgentState>()
            .call(&app, "workspace_file_resolve", payload)?;
        let resolved: WorkspaceResolvedTarget =
            serde_json::from_value(raw).map_err(|_| protocol_error().to_owned())?;
        let canonical_root = std::fs::canonicalize(&resolved.root_path).map_err(|_| {
            crate::i18n::tr(
                "找不到对应的工作区根目录。",
                "Workspace root directory not found.",
            )
            .to_owned()
        })?;
        if !canonical_root.is_dir() {
            return Err(crate::i18n::tr(
                "安全校验失败：工作区根目录无效。",
                "Security check failed: invalid workspace root.",
            )
            .into());
        }
        // Resolve ONLY the parent directory canonically and join the leaf lexically so
        // trashing a symlink removes the symlink itself rather than its target.
        let resolved_entry = PathBuf::from(&resolved.path);
        let Some(raw_parent) = resolved_entry.parent() else {
            return Err(crate::i18n::tr(
                "不能删除系统根目录。",
                "Cannot delete a filesystem root.",
            )
            .into());
        };
        let Some(leaf_name) = resolved_entry.file_name() else {
            return Err(crate::i18n::tr(
                "无效的目标路径。",
                "Invalid target path.",
            )
            .into());
        };
        let canonical_parent = std::fs::canonicalize(raw_parent).map_err(|_| {
            crate::i18n::tr(
                "找不到对应的工作区父目录。",
                "Workspace parent directory not found.",
            )
            .to_owned()
        })?;
        if !canonical_parent.is_dir()
            || (scope != "local" && !canonical_parent.starts_with(&canonical_root))
        {
            return Err(crate::i18n::tr(
                "安全校验失败：目标路径超出工作区范围。",
                "Security check failed: target path is outside the workspace.",
            )
            .into());
        }
        let entry_path = canonical_parent.join(leaf_name);
        let meta = std::fs::symlink_metadata(&entry_path).map_err(|_| {
            crate::i18n::tr(
                "找不到对应的工作区文件或目录。",
                "Workspace file or directory not found.",
            )
            .to_owned()
        })?;
        // Never allow trashing the active root, any ancestor of it, a filesystem root, or home.
        if entry_path.parent().is_none()
            || entry_path == canonical_root
            || canonical_root.starts_with(&entry_path)
        {
            return Err(crate::i18n::tr(
                "不能删除当前根目录或其上级系统目录。",
                "Cannot delete the active root or a parent system folder.",
            )
            .into());
        }
        if !meta.file_type().is_symlink() {
            if let Ok(canonical_entry) = std::fs::canonicalize(&entry_path) {
                if canonical_entry == canonical_root || canonical_root.starts_with(&canonical_entry)
                {
                    return Err(crate::i18n::tr(
                        "不能删除当前根目录或其上级目录。",
                        "Cannot delete the active root or an ancestor folder.",
                    )
                    .into());
                }
            }
        }
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            if let Ok(canonical_home) = std::fs::canonicalize(PathBuf::from(home)) {
                if entry_path == canonical_home {
                    return Err(crate::i18n::tr(
                        "不能删除用户主目录。",
                        "Cannot delete the home directory.",
                    )
                    .into());
                }
            }
        }
        crate::platform::trash_path(&entry_path)
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_workspace_open_file(
    app: AppHandle,
    window: WebviewWindow,
    scope: String,
    agent_id: Option<String>,
    task_id: Option<String>,
    org_id: Option<String>,
    project_id: Option<String>,
    root_key: Option<String>,
    root_path: Option<String>,
    relative_path: String,
    app_path: Option<String>,
) -> Result<(), String> {
    launcher_only(&window)?;
    if relative_path.trim().is_empty() {
        return Err(
            crate::i18n::tr("请指定要打开的工作区文件。", "Please specify a workspace file to open.")
                .into(),
        );
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (resolved, target) = resolve_workspace_target_blocking(
            &app,
            &scope,
            agent_id.as_deref(),
            task_id.as_deref(),
            org_id.as_deref(),
            project_id.as_deref(),
            root_key.as_deref(),
            root_path.as_deref(),
            Some(&relative_path),
        )?;
        if resolved.is_dir || !target.is_file() {
            return Err(
                crate::i18n::tr("目标不是可打开的文件。", "Target is not an openable file.").into(),
            );
        }
        let name = files::sanitize_name(&resolved.name);
        let canonical_leaf = target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        if !is_safe_open_extension(&name) || !is_safe_open_extension(canonical_leaf) {
            return Err(if cfg!(target_os = "macos") {
                crate::i18n::tr(
                    "出于安全考虑，此类型文件请在访达中查看后手动处理。",
                    "For security reasons, please reveal this file in Finder and handle it manually.",
                )
            } else {
                crate::i18n::tr(
                    "出于安全考虑，此类型文件请在资源管理器中查看后手动处理。",
                    "For security reasons, please reveal this file in File Explorer and handle it manually.",
                )
            }
            .into());
        }
        let mime_opt = (!resolved.mime_type.trim().is_empty()).then_some(resolved.mime_type.as_str());
        open_file_in_system_or_app(&target, mime_opt, app_path.as_deref())
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_workspace_copy_file(
    app: AppHandle,
    window: WebviewWindow,
    scope: String,
    agent_id: Option<String>,
    task_id: Option<String>,
    org_id: Option<String>,
    project_id: Option<String>,
    root_key: Option<String>,
    root_path: Option<String>,
    relative_path: String,
) -> Result<(), String> {
    launcher_only(&window)?;
    if relative_path.trim().is_empty() {
        return Err(crate::i18n::tr(
            "请指定要复制的工作区文件。",
            "Please specify a workspace file to copy.",
        )
        .into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (resolved, target) = resolve_workspace_target_blocking(
            &app,
            &scope,
            agent_id.as_deref(),
            task_id.as_deref(),
            org_id.as_deref(),
            project_id.as_deref(),
            root_key.as_deref(),
            root_path.as_deref(),
            Some(&relative_path),
        )?;
        if resolved.is_dir || !target.is_file() {
            return Err(crate::i18n::tr(
                "目标不是可复制的文件。",
                "Target is not a copyable file.",
            )
            .into());
        }
        crate::system_clipboard::write_file_paths(&[target])
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_workspace_preview_html(
    app: AppHandle,
    window: WebviewWindow,
    scope: String,
    agent_id: Option<String>,
    task_id: Option<String>,
    org_id: Option<String>,
    project_id: Option<String>,
    root_key: Option<String>,
    root_path: Option<String>,
    relative_path: String,
) -> Result<String, String> {
    launcher_only(&window)?;
    if relative_path.trim().is_empty() {
        return Err(crate::i18n::tr(
            "请指定要预览的工作区文件。",
            "Please specify a workspace file to preview.",
        )
        .into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let (resolved, target) = resolve_workspace_target_blocking(
            &app,
            &scope,
            agent_id.as_deref(),
            task_id.as_deref(),
            org_id.as_deref(),
            project_id.as_deref(),
            root_key.as_deref(),
            root_path.as_deref(),
            Some(&relative_path),
        )?;
        if resolved.is_dir || !target.is_file() {
            return Err(
                crate::i18n::tr("目标不是可预览的文件。", "Target is not a previewable file.")
                    .into(),
            );
        }
        let name = files::sanitize_name(&resolved.name);
        let ext = std::path::Path::new(&name)
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        convert_legacy_doc_to_html_blocking(&target, &ext)
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_workspace_save_file(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, files::FileSaveState>,
    scope: String,
    agent_id: Option<String>,
    task_id: Option<String>,
    org_id: Option<String>,
    project_id: Option<String>,
    root_key: Option<String>,
    root_path: Option<String>,
    relative_path: String,
) -> Result<bool, String> {
    launcher_only(&window)?;
    if relative_path.trim().is_empty() {
        return Err(
            crate::i18n::tr("请指定要保存的工作区文件。", "Please specify a workspace file to save.")
                .into(),
        );
    }
    let app_for_resolve = app.clone();
    let (resolved, target) = tauri::async_runtime::spawn_blocking(move || {
        resolve_workspace_target_blocking(
            &app_for_resolve,
            &scope,
            agent_id.as_deref(),
            task_id.as_deref(),
            org_id.as_deref(),
            project_id.as_deref(),
            root_key.as_deref(),
            root_path.as_deref(),
            Some(&relative_path),
        )
    })
    .await
    .map_err(|_| worker_error().to_owned())??;
    if resolved.is_dir || !target.is_file() {
        return Err(crate::i18n::tr("只能另存普通文件。", "Only regular files can be saved.").into());
    }
    let slot = files::window_slot(window.label()).ok_or_else(|| {
        crate::i18n::tr("当前窗口无法保存文件。", "Files cannot be saved from this window.")
    })?;
    let _dialog = state.begin(slot)?;
    let name = files::sanitize_name(&resolved.name);
    let destination = tauri::async_runtime::spawn_blocking(move || {
        files::save_file(
            &window,
            crate::i18n::tr("另存工作区文件", "Save Workspace File As"),
            name,
        )
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("无法打开文件保存对话框。", "Unable to open the save file dialog.")
    })??;
    let Some(dest) = destination else {
        return Ok(false);
    };
    tauri::async_runtime::spawn_blocking(move || {
        files::copy_export(&target, &dest)?;
        Ok(true)
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

#[tauri::command]
pub(crate) async fn agent_project_wiki_import_files(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, files::FileSaveState>,
    project_id: String,
    target_dir: Option<String>,
) -> Result<Vec<Value>, String> {
    launcher_only(&window)?;
    let clean_project_id = project_id.trim().to_owned();
    if clean_project_id.is_empty() {
        return Err(
            crate::i18n::tr("请提供有效的项目标识。", "Please provide a valid project ID.").into(),
        );
    }
    let slot = files::window_slot(window.label()).ok_or_else(|| {
        crate::i18n::tr("当前窗口无法导入文件。", "Files cannot be imported from this window.")
    })?;
    let _dialog = state.begin(slot)?;
    let selected = tauri::async_runtime::spawn_blocking(move || {
        files::pick_files(
            &window,
            crate::i18n::tr(
                "导入文件到项目资料库",
                "Import Files to Project Knowledge Base",
            ),
        )
    })
    .await
    .map_err(|_| {
        crate::i18n::tr("无法打开文件选择对话框。", "Unable to open the file picker dialog.")
    })??;
    if selected.is_empty() {
        return Ok(Vec::new());
    }
    let clean_dir = target_dir
        .map(|s| s.trim().trim_matches('/').to_owned())
        .filter(|s| !s.is_empty());
    tauri::async_runtime::spawn_blocking(move || {
        let mut imported = Vec::with_capacity(selected.len());
        let mut seen = std::collections::HashSet::new();
        for path in selected {
            if !seen.insert(path.clone()) {
                continue;
            }
            let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let rel_path = match &clean_dir {
                Some(dir) => format!("{dir}/{file_name}"),
                None => format!("files/{file_name}"),
            };
            let res = app.state::<AgentState>().call(
                &app,
                "project_wiki_save_file",
                json!({
                    "projectId": clean_project_id,
                    "sourcePath": path.to_string_lossy(),
                    "relativePath": rel_path,
                    "overwrite": true,
                }),
            )?;
            imported.push(res);
        }
        Ok(imported)
    })
    .await
    .map_err(|_| worker_error().to_owned())?
}

fn serve_workspace_file_protocol(
    app: &AppHandle,
    method: &Method,
    query: &WorkspaceStreamQuery,
    range_header: Option<&str>,
) -> Response<Vec<u8>> {
    let Ok((resolved, target)) = resolve_workspace_target_blocking(
        app,
        &query.scope,
        query.agent_id.as_deref(),
        query.task_id.as_deref(),
        query.org_id.as_deref(),
        query.project_id.as_deref(),
        query.root_key.as_deref(),
        query.root_path.as_deref(),
        Some(&query.relative_path),
    ) else {
        return empty_protocol_response(StatusCode::NOT_FOUND);
    };
    if resolved.is_dir || !target.is_file() {
        return empty_protocol_response(StatusCode::BAD_REQUEST);
    }
    let mime_type = resolve_artifact_mime(&resolved.name, &resolved.mime_type);
    if !is_safe_protocol_mime(&mime_type) {
        return empty_protocol_response(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    serve_disk_file_response(method, &target, &mime_type, range_header, "no-store")
}

#[derive(Debug, PartialEq, Eq)]
struct ToolImageStreamQuery {
    run_id: String,
    tool_call_id: Option<String>,
    path: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum ToolImageResolved {
    File {
        path: String,
        name: String,
        #[serde(rename = "mimeType", default)]
        mime_type: String,
    },
    Artifact {
        artifact: ToolImageArtifactRef,
    },
}

#[derive(Deserialize)]
struct ToolImageArtifactRef {
    id: String,
}

fn parse_tool_image_stream_query(uri: &tauri::http::Uri) -> Option<ToolImageStreamQuery> {
    if !uri.path().starts_with("/_tool_img/") {
        return None;
    }
    let parsed = tauri::Url::parse(&uri.to_string()).ok()?;
    let mut run_id = String::new();
    let mut tool_call_id = None;
    let mut path = String::new();
    for (k, v) in parsed.query_pairs() {
        let val = v.into_owned();
        if val.is_empty() {
            continue;
        }
        match k.as_ref() {
            "runId" => run_id = val,
            "toolCallId" => tool_call_id = Some(val),
            "path" => path = val,
            _ => {}
        }
    }
    if !valid_id(&run_id) || path.trim().is_empty() || path.len() > 4_096 {
        return None;
    }
    Some(ToolImageStreamQuery {
        run_id,
        tool_call_id,
        path,
    })
}

fn serve_tool_image_protocol(
    app: &AppHandle,
    method: &Method,
    query: &ToolImageStreamQuery,
    range_header: Option<&str>,
) -> Response<Vec<u8>> {
    let mut payload = json!({
        "runId": query.run_id,
        "path": query.path,
    });
    if let Some(tool_call_id) = query.tool_call_id.as_deref() {
        payload["toolCallId"] = json!(tool_call_id);
    }
    let Ok(raw) = app
        .state::<AgentState>()
        .call(app, "run_tool_image_resolve", payload)
    else {
        return empty_protocol_response(StatusCode::NOT_FOUND);
    };
    let Ok(resolved) = serde_json::from_value::<ToolImageResolved>(raw) else {
        return empty_protocol_response(StatusCode::INTERNAL_SERVER_ERROR);
    };
    match resolved {
        ToolImageResolved::Artifact { artifact } => {
            if !valid_id(&artifact.id) {
                return empty_protocol_response(StatusCode::BAD_REQUEST);
            }
            let cached = match resolve_cached_artifact_path(app, &artifact.id) {
                Ok(item) => item,
                Err(code) => return empty_protocol_response(code),
            };
            if !cached.mime_type.starts_with("image/") {
                return empty_protocol_response(StatusCode::UNSUPPORTED_MEDIA_TYPE);
            }
            serve_disk_file_response(
                method,
                &cached.path,
                &cached.mime_type,
                range_header,
                "private, max-age=3600",
            )
        }
        ToolImageResolved::File {
            path,
            name,
            mime_type,
        } => {
            let Ok(target) = std::fs::canonicalize(&path) else {
                return empty_protocol_response(StatusCode::NOT_FOUND);
            };
            if !target.is_file() {
                return empty_protocol_response(StatusCode::BAD_REQUEST);
            }
            let resolved_mime = resolve_artifact_mime(&name, &mime_type);
            if !resolved_mime.starts_with("image/") {
                return empty_protocol_response(StatusCode::UNSUPPORTED_MEDIA_TYPE);
            }
            serve_disk_file_response(
                method,
                &target,
                &resolved_mime,
                range_header,
                "private, max-age=300",
            )
        }
    }
}

fn video_posters_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_directory(app)?.join("video-posters"))
}

fn workspace_poster_cache_key(target: &std::path::Path) -> Option<String> {
    let meta = fs::metadata(target).ok()?;
    let modified_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(target.to_string_lossy().as_bytes());
    hasher.update(b"|");
    hasher.update(meta.len().to_le_bytes());
    hasher.update(modified_ns.to_le_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(35);
    hex.push_str("ws-");
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Some(hex)
}

fn serve_artifact_poster_protocol(
    app: &AppHandle,
    method: &Method,
    raw_segment: &str,
    range_header: Option<&str>,
) -> Response<Vec<u8>> {
    let id = raw_segment.strip_suffix(".jpg").unwrap_or(raw_segment);
    if !valid_id(id) {
        return empty_protocol_response(StatusCode::BAD_REQUEST);
    }
    let cached = match resolve_cached_artifact_path(app, id) {
        Ok(item) => item,
        Err(code) => return empty_protocol_response(code),
    };
    if !cached.mime_type.starts_with("video/") {
        return empty_protocol_response(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    let Ok(cache_dir) = video_posters_dir(app) else {
        return empty_protocol_response(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let Some(poster_path) = crate::video_poster::ensure_video_poster_file(
        &cache_dir,
        &format!("art-{id}"),
        &cached.path,
        &cached.mime_type,
    ) else {
        return empty_protocol_response(StatusCode::NOT_FOUND);
    };
    serve_disk_file_response(
        method,
        &poster_path,
        "image/jpeg",
        range_header,
        "private, max-age=86400",
    )
}

fn serve_workspace_poster_protocol(
    app: &AppHandle,
    method: &Method,
    query: &WorkspaceStreamQuery,
    range_header: Option<&str>,
) -> Response<Vec<u8>> {
    let Ok((resolved, target)) = resolve_workspace_target_blocking(
        app,
        &query.scope,
        query.agent_id.as_deref(),
        query.task_id.as_deref(),
        query.org_id.as_deref(),
        query.project_id.as_deref(),
        query.root_key.as_deref(),
        query.root_path.as_deref(),
        Some(&query.relative_path),
    ) else {
        return empty_protocol_response(StatusCode::NOT_FOUND);
    };
    if resolved.is_dir || !target.is_file() {
        return empty_protocol_response(StatusCode::BAD_REQUEST);
    }
    let mime_type = resolve_artifact_mime(&resolved.name, &resolved.mime_type);
    if !mime_type.starts_with("video/") {
        return empty_protocol_response(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    let Ok(cache_dir) = video_posters_dir(app) else {
        return empty_protocol_response(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let Some(cache_key) = workspace_poster_cache_key(&target) else {
        return empty_protocol_response(StatusCode::NOT_FOUND);
    };
    let Some(poster_path) =
        crate::video_poster::ensure_video_poster_file(&cache_dir, &cache_key, &target, &mime_type)
    else {
        return empty_protocol_response(StatusCode::NOT_FOUND);
    };
    serve_disk_file_response(
        method,
        &poster_path,
        "image/jpeg",
        range_header,
        "private, max-age=3600",
    )
}

#[derive(Debug, PartialEq, Eq)]
struct DraftAttachmentStreamQuery {
    context_id: String,
    id: String,
}

fn parse_draft_attachment_stream_query(
    uri: &tauri::http::Uri,
) -> Option<DraftAttachmentStreamQuery> {
    if !uri.path().starts_with("/_draft/") {
        return None;
    }
    let parsed = tauri::Url::parse(&uri.to_string()).ok()?;
    let mut context_id = String::new();
    let mut id = String::new();
    for (k, v) in parsed.query_pairs() {
        let val = v.into_owned();
        if val.is_empty() {
            continue;
        }
        match k.as_ref() {
            "contextId" => context_id = val,
            "id" => id = val,
            _ => {}
        }
    }
    if !valid_id(&context_id) || !valid_id(&id) {
        return None;
    }
    Some(DraftAttachmentStreamQuery { context_id, id })
}

fn serve_slice_response(
    method: &Method,
    total_len: u64,
    mime_type: &str,
    range_header: Option<&str>,
    cache_control: &str,
    read_slice: impl FnOnce(u64, usize) -> Result<Vec<u8>, ()>,
) -> Response<Vec<u8>> {
    let svg_csp = (mime_type == "image/svg+xml")
        .then_some("default-src 'none'; style-src 'unsafe-inline'");
    match parse_byte_range(range_header, total_len) {
        Ok(Some((start, raw_end))) => {
            let end = raw_end.min(start.saturating_add(STREAM_MAX_RANGE_CHUNK - 1));
            let chunk_len_u64 = end - start + 1;
            let Ok(chunk_len) = usize::try_from(chunk_len_u64) else {
                return empty_protocol_response(StatusCode::PAYLOAD_TOO_LARGE);
            };
            let body = if *method == Method::HEAD {
                Vec::new()
            } else {
                match read_slice(start, chunk_len) {
                    Ok(buf) => buf,
                    Err(()) => return empty_protocol_response(StatusCode::INTERNAL_SERVER_ERROR),
                }
            };
            let content_len = if *method == Method::HEAD {
                chunk_len
            } else {
                body.len()
            };
            let mut builder = Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, mime_type)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(
                    header::CONTENT_RANGE,
                    format!("bytes {start}-{end}/{total_len}"),
                )
                .header(header::CONTENT_LENGTH, content_len.to_string())
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .header(header::CACHE_CONTROL, cache_control)
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
            if let Some(csp) = svg_csp {
                builder = builder.header(header::CONTENT_SECURITY_POLICY, csp);
            }
            builder
                .body(body)
                .unwrap_or_else(|_| empty_protocol_response(StatusCode::INTERNAL_SERVER_ERROR))
        }
        Ok(None) => {
            if total_len > STREAM_MAX_FULL_BYTES && *method != Method::HEAD {
                return empty_protocol_response(StatusCode::PAYLOAD_TOO_LARGE);
            }
            let body = if *method == Method::HEAD {
                Vec::new()
            } else {
                let Ok(cap) = usize::try_from(total_len) else {
                    return empty_protocol_response(StatusCode::PAYLOAD_TOO_LARGE);
                };
                match read_slice(0, cap) {
                    Ok(buf) => buf,
                    Err(()) => return empty_protocol_response(StatusCode::INTERNAL_SERVER_ERROR),
                }
            };
            let mut builder = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime_type)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_LENGTH, total_len.to_string())
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .header(header::CACHE_CONTROL, cache_control)
                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
            if let Some(csp) = svg_csp {
                builder = builder.header(header::CONTENT_SECURITY_POLICY, csp);
            }
            builder
                .body(body)
                .unwrap_or_else(|_| empty_protocol_response(StatusCode::INTERNAL_SERVER_ERROR))
        }
        Err(()) => Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
            .header(header::CONTENT_LENGTH, "0")
            .body(Vec::new())
            .unwrap_or_else(|_| empty_protocol_response(StatusCode::RANGE_NOT_SATISFIABLE)),
    }
}

fn serve_native_attachment_response(
    method: &Method,
    attachment: NativeAttachment,
    range_header: Option<&str>,
) -> Response<Vec<u8>> {
    match attachment {
        NativeAttachment::Image(img) => {
            let mime = resolve_artifact_mime(&img.name, img.mime);
            if !is_safe_protocol_mime(&mime) {
                return empty_protocol_response(StatusCode::UNSUPPORTED_MEDIA_TYPE);
            }
            let total_len = img.bytes.len() as u64;
            serve_slice_response(
                method,
                total_len,
                &mime,
                range_header,
                "private, no-store",
                |start, len| {
                    let begin = usize::try_from(start).map_err(|_| ())?;
                    let end = begin.checked_add(len).ok_or(())?.min(img.bytes.len());
                    Ok(img.bytes[begin..end].to_vec())
                },
            )
        }
        NativeAttachment::File(file) => {
            let mime = resolve_artifact_mime(&file.name, &file.mime);
            if !is_safe_protocol_mime(&mime) {
                return empty_protocol_response(StatusCode::UNSUPPORTED_MEDIA_TYPE);
            }
            serve_slice_response(
                method,
                file.size,
                &mime,
                range_header,
                "private, no-store",
                |start, len| {
                    file.read_range(start, len)
                        .map(|(buf, _)| buf)
                        .map_err(|_| ())
                },
            )
        }
    }
}

fn serve_draft_attachment_protocol(
    app: &AppHandle,
    method: &Method,
    query: &DraftAttachmentStreamQuery,
    range_header: Option<&str>,
) -> Response<Vec<u8>> {
    let Ok(attachment) = app
        .state::<AgentState>()
        .attachment(&query.context_id, &query.id)
    else {
        return empty_protocol_response(StatusCode::NOT_FOUND);
    };
    serve_native_attachment_response(method, attachment, range_header)
}

pub(crate) fn serve_artifact_protocol(
    app: &AppHandle,
    webview_label: &str,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let is_draft_route = request.uri().path().starts_with("/_draft/");
    let allowed_window = if is_draft_route {
        matches!(
            webview_label,
            "launcher"
                | "context"
                | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
                | crate::launcher::DESKTOP_PET_WINDOW_LABEL
        )
    } else {
        matches!(
            webview_label,
            "launcher" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
        )
    };
    if !allowed_window {
        return empty_protocol_response(StatusCode::FORBIDDEN);
    }
    let method = request.method().clone();
    if method == Method::OPTIONS {
        return Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, "0")
            .body(Vec::new())
            .unwrap_or_else(|_| empty_protocol_response(StatusCode::NO_CONTENT));
    }
    if method != Method::GET && method != Method::HEAD {
        return empty_protocol_response(StatusCode::METHOD_NOT_ALLOWED);
    }

    if !valid_artifact_uri(request.uri()) {
        return empty_protocol_response(StatusCode::FORBIDDEN);
    }

    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok());

    if is_draft_route {
        let Some(query) = parse_draft_attachment_stream_query(request.uri()) else {
            return empty_protocol_response(StatusCode::BAD_REQUEST);
        };
        return serve_draft_attachment_protocol(app, &method, &query, range_header);
    }

    if let Some(rest) = request.uri().path().strip_prefix("/_poster/") {
        let segment = rest.split('/').next().unwrap_or("");
        return serve_artifact_poster_protocol(app, &method, segment, range_header);
    }

    if request.uri().path().starts_with("/_ws_poster/") {
        let Some(query) = parse_workspace_stream_query(request.uri()) else {
            return empty_protocol_response(StatusCode::BAD_REQUEST);
        };
        return serve_workspace_poster_protocol(app, &method, &query, range_header);
    }

    if request.uri().path().starts_with("/_ws/") {
        let Some(query) = parse_workspace_stream_query(request.uri()) else {
            return empty_protocol_response(StatusCode::BAD_REQUEST);
        };
        return serve_workspace_file_protocol(app, &method, &query, range_header);
    }

    if request.uri().path().starts_with("/_tool_img/") {
        let Some(query) = parse_tool_image_stream_query(request.uri()) else {
            return empty_protocol_response(StatusCode::BAD_REQUEST);
        };
        return serve_tool_image_protocol(app, &method, &query, range_header);
    }

    let id = request
        .uri()
        .path()
        .trim_start_matches('/')
        .split('/')
        .next()
        .unwrap_or("");
    if !valid_id(id) {
        return empty_protocol_response(StatusCode::BAD_REQUEST);
    }

    let cached = match resolve_cached_artifact_path(app, id) {
        Ok(item) => item,
        Err(code) => return empty_protocol_response(code),
    };
    if !is_safe_protocol_mime(&cached.mime_type) {
        return empty_protocol_response(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    serve_disk_file_response(
        &method,
        &cached.path,
        &cached.mime_type,
        range_header,
        "private, max-age=3600",
    )
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn daemon_handshake_preserves_the_first_browser_host_call() {
        use std::os::unix::net::UnixListener;

        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("daemon.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream);
            let mut hello = String::new();
            reader.read_line(&mut hello).unwrap();
            assert_eq!(serde_json::from_str::<Value>(&hello).unwrap()["type"], "hello");
            reader.get_mut().write_all(
                b"{\"type\":\"welcome\"}\n{\"hostCall\":\"inventory\",\"method\":\"browser_tab_list\"}\n",
            ).unwrap();
        });
        let mut reader = connect_and_handshake_daemon(socket.to_str().unwrap(), "test-token", "host").unwrap();
        let mut next = String::new();
        reader.read_line(&mut next).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&next).unwrap()["method"], "browser_tab_list");
        server.join().unwrap();
    }

    #[test]
    fn context_menu_only_gets_project_routing_fields() {
        assert_eq!(normalize_caller_role("context"), Some("context"));
        assert_eq!(normalize_caller_role("settings"), Some("settings"));
        assert_eq!(
            normalize_caller_role(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL),
            Some("workspace")
        );
        assert_eq!(normalize_caller_role("pinned-tool-test"), Some("pinned-tool"));
        assert_eq!(normalize_caller_role("unknown-surface"), None);

        assert!(is_valid_workspace_rpc_method("quick_action_routing_get"));
        assert!(is_valid_workspace_rpc_method("brand_new_hot_updated_rpc"));
        assert!(!is_valid_workspace_rpc_method("daemon_shutdown"));
        assert!(!is_valid_workspace_rpc_method("tool_source_from_picker"));
        assert!(!is_valid_workspace_rpc_method("background_tick"));
        assert!(!is_valid_workspace_rpc_method("BadName"));
        assert!(!is_valid_workspace_rpc_method("has-dash"));

        let projects = context_project_choices(
            json!([
                {"orgId": "org", "id": "p", "defaultCwd": "/docs", "defaultAgentId": "editor",
                 "instructions": "private", "pinnedDocIds": ["d"], "summary": "private"},
                {"orgId": "org", "id": "old", "archived": true, "referencePaths": ["/old"]},
                {"orgId": "other", "id": "private"}
            ]),
            "org",
        );
        assert_eq!(
            projects,
            json!([{"orgId": "org", "id": "p", "defaultCwd": "/docs", "defaultAgentId": "editor"}])
        );
    }

    #[test]
    fn connector_settings_can_refresh_without_a_focus_change() {
        assert!(settings_receives_plugin_event("plugin-event"));
        assert!(settings_receives_plugin_event("plugin-capabilities-changed"));
        assert!(!settings_receives_plugin_event("agent-update-state"));
        assert_eq!(normalize_caller_role("settings"), Some("settings"));
        for method in ["connector_platforms_list", "connector_provider_ui_list", "endpoints_list"] {
            assert!(is_valid_workspace_rpc_method(method));
        }
    }

    #[test]
    fn byte_range_parser_handles_avfoundation_probes_suffixes_and_bounds() {
        assert_eq!(parse_byte_range(None, 1000), Ok(None));
        assert_eq!(parse_byte_range(Some("bytes=0-1"), 1000), Ok(Some((0, 1))));
        assert_eq!(parse_byte_range(Some("bytes=0-"), 1000), Ok(Some((0, 999))));
        assert_eq!(parse_byte_range(Some("bytes=500-99999"), 1000), Ok(Some((500, 999))));
        assert_eq!(parse_byte_range(Some("bytes=-200"), 1000), Ok(Some((800, 999))));
        assert_eq!(parse_byte_range(Some("bytes=-5000"), 1000), Ok(Some((0, 999))));
        assert_eq!(parse_byte_range(Some("bytes=1000-"), 1000), Err(()));
        assert_eq!(parse_byte_range(Some("bytes=50-20"), 1000), Err(()));
        assert_eq!(parse_byte_range(Some("bytes=0-1"), 0), Err(()));
        let five_gib: u64 = 5 * 1024 * 1024 * 1024;
        assert_eq!(
            parse_byte_range(Some("bytes=4294967296-4294968319"), five_gib),
            Ok(Some((4_294_967_296, 4_294_968_319)))
        );
        assert_eq!(
            parse_byte_range(Some("bytes=-1024"), five_gib),
            Ok(Some((five_gib - 1024, five_gib - 1)))
        );
        assert_eq!(resolve_artifact_mime("片头.mp4", "application/octet-stream"), "video/mp4");
        assert_eq!(resolve_artifact_mime("bgm.mp3", ""), "audio/mpeg");
        assert_eq!(resolve_artifact_mime("doc.pdf", "application/pdf; charset=binary"), "application/pdf");
        assert_eq!(resolve_artifact_mime("page.html", "text/html"), "application/octet-stream");
        assert_eq!(resolve_artifact_mime("script.js", "application/javascript"), "application/octet-stream");
        assert!(valid_artifact_uri(&"keyline-artifact://localhost/abc/file.mp4".parse().unwrap()));
        assert!(valid_artifact_uri(&"http://keyline-artifact.localhost/abc/file.mp4".parse().unwrap()));
        assert!(valid_artifact_uri(&"https://keyline-artifact.localhost/abc/file.mp4".parse().unwrap()));
        assert!(!valid_artifact_uri(&"keyline-artifact://evil.com/abc/file.mp4".parse().unwrap()));
        assert!(!valid_artifact_uri(&"keyline-artifact://localhost:9999/abc/file.mp4".parse().unwrap()));
    }

    #[test]
    fn serve_disk_file_response_streams_ranges_and_head_without_loading_whole_file() {
        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("sample.mp4");
        let payload: Vec<u8> = (0..1024u32).map(|i| (i % 251) as u8).collect();
        fs::write(&file_path, &payload).unwrap();

        let head = serve_disk_file_response(&Method::HEAD, &file_path, "video/mp4", None, "private, max-age=3600");
        assert_eq!(head.status(), StatusCode::OK);
        assert_eq!(head.headers().get(header::CONTENT_LENGTH).unwrap(), "1024");
        assert_eq!(head.headers().get(header::ACCEPT_RANGES).unwrap(), "bytes");
        assert!(head.body().is_empty());

        let partial = serve_disk_file_response(
            &Method::GET,
            &file_path,
            "video/mp4",
            Some("bytes=100-199"),
            "private, max-age=3600",
        );
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(partial.headers().get(header::CONTENT_RANGE).unwrap(), "bytes 100-199/1024");
        assert_eq!(partial.headers().get(header::CONTENT_LENGTH).unwrap(), "100");
        assert_eq!(partial.body().as_slice(), &payload[100..200]);

        let full = serve_disk_file_response(&Method::GET, &file_path, "video/mp4", None, "no-store");
        assert_eq!(full.status(), StatusCode::OK);
        assert_eq!(full.body().as_slice(), payload.as_slice());
    }

    #[test]
    fn workspace_stream_query_parser_validates_scope_and_decodes_utf8_paths() {
        let uri: tauri::http::Uri =
            "keyline-artifact://localhost/_ws/file.mp4?scope=agent&agentId=agent%3Adirector&rootKey=agent&path=renders%2F%E7%89%87%E5%A4%B4.mp4&v=12345"
                .parse()
                .unwrap();
        assert!(valid_artifact_uri(&uri));
        assert_eq!(
            parse_workspace_stream_query(&uri),
            Some(WorkspaceStreamQuery {
                scope: "agent".into(),
                agent_id: Some("agent:director".into()),
                task_id: None,
                org_id: None,
                project_id: None,
                root_key: Some("agent".into()),
                root_path: None,
                relative_path: "renders/片头.mp4".into(),
            })
        );
        let project_uri: tauri::http::Uri =
            "keyline-artifact://localhost/_ws/file.pdf?scope=project&projectId=proj-1&rootKey=wiki&path=files%2Fspec.pdf&v=1"
                .parse()
                .unwrap();
        assert_eq!(
            parse_workspace_stream_query(&project_uri),
            Some(WorkspaceStreamQuery {
                scope: "project".into(),
                agent_id: None,
                task_id: None,
                org_id: None,
                project_id: Some("proj-1".into()),
                root_key: Some("wiki".into()),
                root_path: None,
                relative_path: "files/spec.pdf".into(),
            })
        );
        let poster_uri: tauri::http::Uri =
            "keyline-artifact://localhost/_ws_poster/poster.jpg?scope=project&projectId=proj-1&rootKey=wiki&path=files%2Fdemo.mp4"
                .parse()
                .unwrap();
        assert_eq!(
            parse_workspace_stream_query(&poster_uri),
            Some(WorkspaceStreamQuery {
                scope: "project".into(),
                agent_id: None,
                task_id: None,
                org_id: None,
                project_id: Some("proj-1".into()),
                root_key: Some("wiki".into()),
                root_path: None,
                relative_path: "files/demo.mp4".into(),
            })
        );
        let local_uri: tauri::http::Uri =
            "keyline-artifact://localhost/_ws/file.png?scope=local&rootPath=%2FUsers%2Fdemo%2Fdocs&path=assets%2Fcover.png"
                .parse()
                .unwrap();
        assert_eq!(
            parse_workspace_stream_query(&local_uri),
            Some(WorkspaceStreamQuery {
                scope: "local".into(),
                agent_id: None,
                task_id: None,
                org_id: None,
                project_id: None,
                root_key: None,
                root_path: Some("/Users/demo/docs".into()),
                relative_path: "assets/cover.png".into(),
            })
        );
        let local_missing_root: tauri::http::Uri =
            "keyline-artifact://localhost/_ws/file.png?scope=local&path=cover.png"
                .parse()
                .unwrap();
        assert_eq!(parse_workspace_stream_query(&local_missing_root), None);
        let invalid_scope: tauri::http::Uri =
            "keyline-artifact://localhost/_ws/file.mp4?scope=system&path=a.mp4"
                .parse()
                .unwrap();
        assert_eq!(parse_workspace_stream_query(&invalid_scope), None);
        let missing_path: tauri::http::Uri =
            "keyline-artifact://localhost/_ws/file.mp4?scope=matter&taskId=t1"
                .parse()
                .unwrap();
        assert_eq!(parse_workspace_stream_query(&missing_path), None);
        let regular_artifact: tauri::http::Uri =
            "keyline-artifact://localhost/art123/file.mp4?scope=agent&path=a.mp4"
                .parse()
                .unwrap();
        assert_eq!(parse_workspace_stream_query(&regular_artifact), None);
    }

    #[test]
    fn tool_image_stream_query_parser_validates_run_and_decodes_paths() {
        let uri: tauri::http::Uri =
            "keyline-artifact://localhost/_tool_img/file.png?runId=b706a4de-b2b8-4875-90f0-82afad264d6a&toolCallId=call-1&path=%2Ftmp%2F%E6%88%AA%E5%9B%BE.png"
                .parse()
                .unwrap();
        assert!(valid_artifact_uri(&uri));
        assert_eq!(
            parse_tool_image_stream_query(&uri),
            Some(ToolImageStreamQuery {
                run_id: "b706a4de-b2b8-4875-90f0-82afad264d6a".into(),
                tool_call_id: Some("call-1".into()),
                path: "/tmp/截图.png".into(),
            })
        );
        let bad_run: tauri::http::Uri =
            "keyline-artifact://localhost/_tool_img/file.png?runId=../bad&path=%2Ftmp%2Fa.png"
                .parse()
                .unwrap();
        assert_eq!(parse_tool_image_stream_query(&bad_run), None);
        let missing_path: tauri::http::Uri =
            "keyline-artifact://localhost/_tool_img/file.png?runId=b706a4de-b2b8-4875-90f0-82afad264d6a"
                .parse()
                .unwrap();
        assert_eq!(parse_tool_image_stream_query(&missing_path), None);
    }

    #[test]
    fn draft_attachment_stream_query_and_range_response_work() {
        let ctx_uuid = "b706a4de-b2b8-4875-90f0-82afad264d6a";
        let att_uuid = "2b45a11f-6f66-46a2-9f4e-6e9ef891f2a1";
        let uri: tauri::http::Uri = format!(
            "keyline-artifact://localhost/_draft/file.png?contextId={ctx_uuid}&id={att_uuid}"
        )
        .parse()
        .unwrap();
        assert!(valid_artifact_uri(&uri));
        assert_eq!(
            parse_draft_attachment_stream_query(&uri),
            Some(DraftAttachmentStreamQuery {
                context_id: ctx_uuid.into(),
                id: att_uuid.into(),
            })
        );
        let bad_ctx: tauri::http::Uri = format!(
            "keyline-artifact://localhost/_draft/file.png?contextId=../bad&id={att_uuid}"
        )
        .parse()
        .unwrap();
        assert_eq!(parse_draft_attachment_stream_query(&bad_ctx), None);
        let missing_id: tauri::http::Uri = format!(
            "keyline-artifact://localhost/_draft/file.png?contextId={ctx_uuid}"
        )
        .parse()
        .unwrap();
        assert_eq!(parse_draft_attachment_stream_query(&missing_id), None);

        let temp = tempfile::tempdir().unwrap();
        let img_path = temp.path().join("shot.png");
        fs::write(&img_path, b"\x89PNG\r\n\x1a\n0123456789").unwrap();
        let file = ContextFile::open(&img_path).unwrap();
        let (slice, total) = file.read_range(4, 6).unwrap();
        assert_eq!(total, 18);
        assert_eq!(slice, b"\r\n\x1a\n01");

        let partial = serve_native_attachment_response(
            &Method::GET,
            NativeAttachment::File(file.clone()),
            Some("bytes=0-7"),
        );
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(partial.body(), b"\x89PNG\r\n\x1a\n");

        let head = serve_native_attachment_response(
            &Method::HEAD,
            NativeAttachment::File(file),
            None,
        );
        assert_eq!(head.status(), StatusCode::OK);
        assert!(head.body().is_empty());
        assert_eq!(
            head.headers().get(header::CONTENT_LENGTH).unwrap(),
            "18"
        );
    }

    #[test]
    fn agent_links_open_only_web_addresses_without_credentials() {
        assert!(web_link("https://example.com/doc#section").is_ok());
        assert!(web_link("http://example.com/").is_ok());
        for invalid in [
            "javascript:alert(1)",
            "file:///private/tmp/example",
            "https://user:password@example.com",
            "https://example.com/\nfile",
            "//example.com",
        ] {
            assert!(web_link(invalid).is_err());
        }
    }

    #[test]
    fn native_attachment_uses_selected_descriptor_and_expires_after_ack() {
        let temp = tempfile::tempdir().unwrap();
        let staged_dir = temp.path().join("staged-uploads");
        fs::create_dir_all(&staged_dir).unwrap();
        let selected = temp.path().join("note.json");
        fs::write(&selected, b"first").unwrap();
        let file = ContextFile::open(&selected).unwrap();
        let id = file.id.clone();
        fs::rename(&selected, temp.path().join("original.json")).unwrap();
        fs::write(&selected, b"replacement").unwrap();

        let state = AgentState::default();
        let request = DraftAttachment::Context {
            context_id: "selected".into(),
            id,
        };
        assert!(state.stage_attachment_to_dir(&staged_dir, &request).is_err());
        state.remember_context(
            "selected",
            &ContextSnapshot {
                selected_files: vec![file],
                ..Default::default()
            },
        );
        let PreparedAttachment::Staged(staged) =
            state.stage_attachment_to_dir(&staged_dir, &request).unwrap()
        else {
            panic!("expected staged attachment");
        };
        assert_eq!(fs::read(&staged.staged_path).unwrap(), b"first");
        assert_eq!(staged.mime_type, "application/json");
        state.consume_attachments(std::slice::from_ref(&request));
        assert!(state.stage_attachment_to_dir(&staged_dir, &request).is_err());

        // Large file (> 20 MiB) opens and streams into staged dir without any 10/16 MiB cap
        let big_video = temp.path().join("promo-4k.mp4");
        {
            let mut f = fs::File::create(&big_video).unwrap();
            f.write_all(b"ftypisom").unwrap();
            f.set_len(24 * 1024 * 1024).unwrap();
        }
        let big_ctx = ContextFile::open(&big_video).unwrap();
        assert_eq!(big_ctx.mime, "video/mp4");
        assert_eq!(big_ctx.size, 24 * 1024 * 1024);
        let big_id = big_ctx.id.clone();
        state.remember_grant(ContextGrant {
            context_id: "big".into(),
            image: None,
            files: vec![big_ctx],
        });
        let big_req = DraftAttachment::Context {
            context_id: "big".into(),
            id: big_id,
        };
        let PreparedAttachment::Staged(big_staged) =
            state.stage_attachment_to_dir(&staged_dir, &big_req).unwrap()
        else {
            panic!("expected staged attachment");
        };
        assert_eq!(fs::metadata(&big_staged.staged_path).unwrap().len(), 24 * 1024 * 1024);
        assert_eq!(big_staged.mime_type, "video/mp4");
    }

    #[test]
    fn native_attachment_rejects_symlinks_directories_and_over_budget_reads() {
        let temp = tempfile::tempdir().unwrap();
        let original = temp.path().join("note");
        let symlink = temp.path().join("alias");
        fs::write(&original, b"abc").unwrap();
        std::os::unix::fs::symlink(&original, &symlink).unwrap();
        assert!(ContextFile::open(temp.path()).is_none());
        assert!(ContextFile::open(&symlink).is_none());
        let file = ContextFile::open(&original).unwrap();
        assert!(file.read(2).is_err());
        assert_eq!(file.read(3).unwrap(), b"abc");

        // ContextFolder accepts real directories, rejects files and symlinks, and builds a bounded overview.
        let sub = temp.path().join("src");
        fs::create_dir(&sub).unwrap();
        fs::write(sub.join("main.rs"), b"fn main() {}").unwrap();
        fs::write(temp.path().join("README.md"), b"# Demo Folder\nOverview text").unwrap();
        let dir_symlink = temp.path().join("dir-link");
        std::os::unix::fs::symlink(&sub, &dir_symlink).unwrap();
        assert!(crate::context::ContextFolder::open(&original).is_none());
        assert!(crate::context::ContextFolder::open(&dir_symlink).is_none());
        let folder = crate::context::ContextFolder::open(temp.path()).unwrap();
        assert!(folder.entry_count >= 2);
        let (tree, readme) = folder.build_overview();
        assert!(tree.contains("src/"));
        assert!(tree.contains("main.rs"));
        assert!(readme.unwrap_or_default().contains("Demo Folder"));
    }

    #[test]
    fn rpc_write_queue_handles_concurrent_bursts_and_reports_disconnect() {
        let (tx, rx) = bounded::<Vec<u8>>(RPC_WRITE_QUEUE_CAPACITY);
        for i in 0..32u32 {
            enqueue_rpc_frame(
                &tx,
                format!("{i}\n").into_bytes(),
                RPC_WRITE_ENQUEUE_TIMEOUT,
            )
            .expect("burst well within queue capacity should succeed");
        }
        for _ in 0..32 {
            assert!(rx.try_recv().is_ok());
        }

        // Verify backpressure waits briefly instead of failing immediately on transient saturation.
        let (tight_tx, tight_rx) = bounded::<Vec<u8>>(1);
        enqueue_rpc_frame(&tight_tx, b"first\n".to_vec(), Duration::from_millis(50)).unwrap();
        let drain = thread::spawn(move || {
            thread::sleep(Duration::from_millis(20));
            let first = tight_rx.recv().unwrap();
            let second = tight_rx.recv().unwrap();
            (first, second)
        });
        enqueue_rpc_frame(&tight_tx, b"second\n".to_vec(), Duration::from_millis(200))
            .expect("should wait for consumer instead of failing immediately");
        let (first, second) = drain.join().unwrap();
        assert_eq!(first, b"first\n");
        assert_eq!(second, b"second\n");

        // Verify timeout vs disconnect distinction.
        let (full_tx, _full_rx) = bounded::<Vec<u8>>(1);
        enqueue_rpc_frame(&full_tx, b"one\n".to_vec(), Duration::from_millis(50)).unwrap();
        let timeout_err =
            enqueue_rpc_frame(&full_tx, b"two\n".to_vec(), Duration::from_millis(15)).unwrap_err();
        assert!(timeout_err.contains("正在处理其他操作"));

        drop(_full_rx);
        let disc_err =
            enqueue_rpc_frame(&full_tx, b"three\n".to_vec(), Duration::from_millis(50))
                .unwrap_err();
        assert_eq!(disc_err, worker_error());
    }

    #[test]
    fn rpc_timeout_tiers_and_messages_match_operation_categories() {
        assert_eq!(timeout_from_class(Some("ack")), Some(ACK_TIMEOUT));
        assert_eq!(timeout_from_class(Some("io")), Some(IO_RPC_TIMEOUT));
        assert_eq!(timeout_from_class(Some("long")), Some(LONG_RPC_TIMEOUT));
        assert_eq!(timeout_from_class(Some("extended")), Some(Duration::from_secs(150)));
        assert_eq!(timeout_from_class(Some("bogus")), None);

        assert_eq!(rpc_timeout_for_method("channel_workspace_bundle"), ACK_TIMEOUT);
        assert_eq!(rpc_timeout_for_method("send"), ACK_TIMEOUT);
        assert_eq!(rpc_timeout_for_method("matter_create"), IO_RPC_TIMEOUT);
        assert_eq!(rpc_timeout_for_method("matter_workspace_diff"), IO_RPC_TIMEOUT);
        assert_eq!(rpc_timeout_for_method("runtime_probe"), IO_RPC_TIMEOUT);
        for method in [
            "runtime_setup_path",
            "runtime_install_start",
            "workspace_migrate_legacy_chats",
            "matter_independent_verify",
            "matter_review_action",
        ] {
            assert!(is_valid_workspace_rpc_method(method));
            assert_eq!(rpc_timeout_for_method(method), IO_RPC_TIMEOUT);
        }
        for method in [
            "workspace_review_settings_get",
            "workspace_review_settings_set",
            "memory_undo_learning_receipt",
        ] {
            assert!(is_valid_workspace_rpc_method(method));
        }
        assert_eq!(rpc_timeout_for_method("context_quick_run"), LONG_RPC_TIMEOUT);
        assert_eq!(rpc_timeout_for_method("partner_sandbox_test"), LONG_RPC_TIMEOUT);
        assert!(rpc_timeout_for_method("proactive_revision") > LONG_RPC_TIMEOUT);
        assert_eq!(rpc_timeout_for_method("proactive_draft_preview"), LONG_RPC_TIMEOUT);
        assert_eq!(rpc_timeout_for_method("tool_run"), LONG_RPC_TIMEOUT);
        assert_eq!(rpc_timeout_for_method("workspace_sync_run"), LONG_RPC_TIMEOUT);

        assert_eq!(
            rpc_timeout_error("send", ACK_TIMEOUT),
            "Agent 未及时确认操作，请查看当前会话。"
        );
        let bundle_err = rpc_timeout_error("channel_workspace_bundle", ACK_TIMEOUT);
        assert!(bundle_err.contains("工作台状态刷新超时"));
        assert!(bundle_err.contains("channel_workspace_bundle"));
        let io_err = rpc_timeout_error("runtime_probe", IO_RPC_TIMEOUT);
        assert!(io_err.contains("45s"));
        assert!(io_err.contains("runtime_probe"));
    }

    #[test]
    fn legacy_doc_html_preview_enforces_allowlist_and_converts_real_doc() {
        let dir = tempfile::tempdir().unwrap();
        let fake_script = dir.path().join("evil.sh");
        std::fs::write(&fake_script, "#!/bin/sh\necho hi\n").unwrap();
        assert!(convert_legacy_doc_to_html_blocking(&fake_script, "sh").is_err());
        assert!(convert_legacy_doc_to_html_blocking(&fake_script, "docx").is_err());

        #[cfg(target_os = "macos")]
        {
            let html_src = dir.path().join("src.html");
            let doc_blob = dir.path().join("extensionless-blob");
            std::fs::write(
                &html_src,
                "<!doctype html><html><head><meta charset=\"utf-8\"></head><body><h1>旧版文档预览</h1></body></html>",
            )
            .unwrap();
            let status = Command::new("/usr/bin/textutil")
                .args(["-convert", "doc", "-output"])
                .arg(&doc_blob)
                .arg(&html_src)
                .status()
                .expect("textutil should run on macOS");
            assert!(status.success());
            let html = convert_legacy_doc_to_html_blocking(&doc_blob, "doc")
                .expect("legacy .doc blob should convert cleanly via textutil");
            assert!(html.contains("旧版文档预览"));
        }
    }

    #[test]
    fn dynamic_island_window_allowed_for_workspace_rpc_and_launcher_commands() {
        let island = crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL;
        assert!(is_allowed_launcher_window(island));
        assert_eq!(normalize_caller_role(island), Some("island"));
        for method in [
            "channel_workspace_bundle",
            "runtime_providers_list",
            "runtime_quota_status",
            "plugin_island_snapshot",
            "plugin_island_refresh",
            "plugin_island_action",
            "plugin_island_widget_html",
            "approval_resolve",
            "channel_mark_viewed",
        ] {
            assert!(
                is_valid_workspace_rpc_method(method),
                "dynamic-island method {method} must pass transport syntax check"
            );
        }
        assert_eq!(normalize_caller_role("unknown-window"), None);
        assert!(!is_allowed_launcher_window("unknown-window"));
        assert_eq!(normalize_caller_role("launcher"), Some("launcher"));
        assert_eq!(
            normalize_caller_role(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL),
            Some("workspace")
        );

        let parsed: SendRequest = serde_json::from_value(json!({
            "requestId": "req-1",
            "text": "hello",
            "reasoningEffort": "high",
            "futureParam": { "nested": true }
        }))
        .expect("SendRequest should transparently deserialize future fields");
        assert_eq!(parsed.extra.get("reasoningEffort"), Some(&json!("high")));
        assert_eq!(parsed.extra.get("futureParam"), Some(&json!({ "nested": true })));
    }

    #[test]
    fn matter_doc_export_helpers_validate_ids_and_filenames() {
        assert!(valid_doc_id("doc:550e8400-e29b-41d4-a716-446655440000"));
        assert!(valid_doc_id("doc_1.v2"));
        assert!(!valid_doc_id(""));
        assert!(!valid_doc_id("../secret"));
        assert!(!valid_doc_id("doc/slash"));

        assert_eq!(
            doc_export_filename("superun 17 类问题根因与研发排期", "root-causes", "markdown"),
            "superun 17 类问题根因与研发排期.md"
        );
        assert_eq!(
            doc_export_filename("评审报告.md", "review.md", "markdown"),
            "评审报告.md"
        );
        assert_eq!(
            doc_export_filename("config", "cfg", "json"),
            "config.json"
        );
        assert_eq!(
            doc_export_filename("", "fallback-log", "text"),
            "fallback-log.txt"
        );
        assert_eq!(doc_format_mime_type("markdown"), "text/markdown");
        assert_eq!(doc_format_mime_type("json"), "application/json");
        assert_eq!(doc_format_mime_type("text"), "text/plain");
    }
}
