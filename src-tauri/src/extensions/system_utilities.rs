use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::{Channel, JavaScriptChannelId};
use tauri::WebviewWindow;

pub(super) const MOLE_ID: &str = "keyline.mole";
pub(super) const HOMEBREW_ID: &str = "keyline.homebrew";

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MoleMonitorUpdate {
    Sample { data: Value },
    Failed { error: String },
}

fn check_mole_monitor_scope(
    window: &WebviewWindow,
    extension_id: &str,
    subscription: &str,
) -> Result<(), String> {
    if extension_id != MOLE_ID
        || !super::allows_launcher_extension(window, extension_id)
        || uuid::Uuid::parse_str(subscription).is_err()
    {
        return Err("此窗口或扩展无法访问 Mole 监控。".into());
    }
    Ok(())
}

#[tauri::command]
pub fn extension_mole_monitor_start(
    window: WebviewWindow,
    extension_id: String,
    subscription: String,
    updates: Channel<MoleMonitorUpdate>,
) -> Result<(), String> {
    check_mole_monitor_scope(&window, &extension_id, &subscription)?;
    #[cfg(target_os = "macos")]
    return macos::start_monitor(window, subscription, updates);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = updates;
        Err("Mole 扩展仅支持 macOS。".into())
    }
}

#[tauri::command]
pub fn extension_mole_monitor_stop(
    window: WebviewWindow,
    extension_id: String,
    subscription: String,
) -> Result<(), String> {
    check_mole_monitor_scope(&window, &extension_id, &subscription)?;
    #[cfg(target_os = "macos")]
    macos::mole_monitor::stop(window.label(), Some(&subscription));
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) fn shutdown_mole_monitor() {
    macos::mole_monitor::stop_all();
}

#[cfg(target_os = "macos")]
pub(crate) fn stop_mole_monitor_window(label: &str) {
    macos::mole_monitor::stop(label, None);
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum MoleRequest {
    Status,
    CleanupState,
    Install,
    Preview,
    Clean {
        token: String,
    },
    Inspect {
        view: MoleInspection,
        path: Option<String>,
    },
    ChooseFolder,
    PreviewOptimization,
    Optimize,
    SlimScan,
    SlimApply {
        token: String,
        paths: Vec<String>,
    },
    TaskInventory {
        task: MoleTask,
        #[serde(rename = "includeIcons")]
        include_icons: Option<bool>,
        refresh: Option<bool>,
    },
    TaskPreview {
        task: MoleTask,
        target: Option<String>,
    },
    TaskApply {
        token: String,
        task: Option<MoleTask>,
    },
    Open {
        tool: MoleTool,
        mode: MoleMode,
    },
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum MoleTask {
    Uninstall,
    Purge,
    Installer,
    Optimize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MoleInspection {
    Analyze,
    Monitor,
    History,
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum MoleMode {
    Preview,
    Run,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MoleTool {
    Analyze,
    Monitor,
    History,
    Uninstall,
    Purge,
    Installer,
    Optimize,
    Slim,
    CleanWhitelist,
    OptimizeWhitelist,
    PurgePaths,
    TouchId,
    Completion,
    Update,
    Remove,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum BrewInstallation {
    AppleSilicon,
    Intel,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BrewAction {
    Install,
    Upgrade,
    Uninstall,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BrewKind {
    Formula,
    Cask,
}

#[derive(Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum HomebrewRequest {
    Status,
    Install,
    Inventory {
        installation_id: BrewInstallation,
    },
    Change {
        installation_id: BrewInstallation,
        action: BrewAction,
        kind: BrewKind,
        name: String,
    },
}

#[tauri::command]
pub async fn extension_mole(
    window: WebviewWindow,
    extension_id: String,
    request: MoleRequest,
    updates: Option<JavaScriptChannelId>,
) -> Result<Value, String> {
    if extension_id != MOLE_ID || !super::allows_launcher_extension(&window, &extension_id) {
        return Err("此窗口或扩展无法访问 Mole。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            let updates = updates.map(|id| id.channel_on(window.as_ref().clone()));
            macos::mole(&window, request, &|| false, updates.as_ref())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = updates;
            run_mole(&window, request, &|| false)
        }
    })
    .await
    .map_err(super::friendly)?
}

pub(super) fn run_mole(
    window: &WebviewWindow,
    request: MoleRequest,
    cancelled: &dyn Fn() -> bool,
) -> Result<Value, String> {
    #[cfg(target_os = "macos")]
    return macos::mole(window, request, cancelled, None);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, request, cancelled);
        Err("Mole 扩展仅支持 macOS。".into())
    }
}

#[tauri::command]
pub async fn extension_homebrew(
    window: WebviewWindow,
    extension_id: String,
    request: HomebrewRequest,
) -> Result<Value, String> {
    if extension_id != HOMEBREW_ID || !super::allows_launcher_extension(&window, &extension_id) {
        return Err("此窗口或扩展无法访问 Homebrew。".into());
    }
    tauri::async_runtime::spawn_blocking(move || run_homebrew(&window, request, &|| false))
        .await
        .map_err(super::friendly)?
}

pub(super) fn run_homebrew(
    window: &WebviewWindow,
    request: HomebrewRequest,
    cancelled: &dyn Fn() -> bool,
) -> Result<Value, String> {
    #[cfg(target_os = "macos")]
    return macos::homebrew(window, request, cancelled);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, request, cancelled);
        Err("此 Homebrew 扩展仅支持 macOS。".into())
    }
}

#[cfg(target_os = "macos")]
mod macos {
    pub(super) mod mole_monitor;
    mod mole_slim;
    mod mole_smc;
    mod mole_tasks;
    mod mole_uninstall;
    use std::{
        env,
        fs::{self, OpenOptions},
        io::{self, Read, Seek, SeekFrom, Write},
        os::unix::{
            fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
            process::CommandExt,
        },
        path::{Path, PathBuf},
        process::{Child, Command, ExitStatus, Stdio},
        sync::{mpsc, Mutex},
        thread,
        time::{Duration, Instant, SystemTime},
    };

    use serde_json::{json, Value};
    use tauri::{ipc::Channel, Manager, WebviewWindow};
    use uuid::Uuid;

    use super::{
        BrewAction, BrewInstallation, BrewKind, HomebrewRequest, MoleInspection, MoleMode,
        MoleMonitorUpdate, MoleRequest, MoleTask, MoleTool, HOMEBREW_ID, MOLE_ID,
    };
    use crate::extensions::{check_tool_capability, files, friendly, ToolCapability};
    use files::confirm;

    const PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";
    const LOG_LIMIT: usize = 1024 * 1024;
    const INVENTORY_LIMIT: usize = 16 * 1024 * 1024;
    const MOLE_SCAN_TIMEOUT: Duration = Duration::from_secs(14 * 60);
    const BREW_READ_TIMEOUT: Duration = Duration::from_secs(90);
    const PREVIEW_TTL: Duration = Duration::from_secs(10 * 60);
    const TERMINAL_TIMEOUT: Duration = Duration::from_secs(28 * 60);
    const MOLE_INSTALLER: &str = "https://raw.githubusercontent.com/tw93/Mole/main/install.sh";
    const BREW_INSTALLER: &str =
        "https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh";

    static BREW_OPERATION: Mutex<()> = Mutex::new(());
    static MOLE_OPERATION: Mutex<()> = Mutex::new(());
    static MOLE_CLEANUP: Mutex<MoleCleanup> = Mutex::new(MoleCleanup::Idle);

    pub(super) fn start_monitor(
        window: WebviewWindow,
        subscription: String,
        updates: tauri::ipc::Channel<MoleMonitorUpdate>,
    ) -> Result<(), String> {
        check_tool_capability(window.app_handle(), MOLE_ID, ToolCapability::MoleManage)?;
        mole_monitor::start(window.label().to_owned(), subscription, updates)
    }

    enum MoleCleanup {
        Idle,
        Scanning(Instant),
        Preview(Preview),
        Cleaning(Instant),
        Result(Value),
        Failed(String),
    }

    impl MoleCleanup {
        fn snapshot(&self) -> Value {
            match self {
                Self::Idle => json!({ "state": "idle" }),
                Self::Scanning(start) => {
                    json!({ "state": "scanning", "elapsedSeconds": start.elapsed().as_secs() })
                }
                Self::Preview(preview) => {
                    json!({ "state": "preview", "preview": preview.response() })
                }
                Self::Cleaning(start) => {
                    json!({ "state": "cleaning", "elapsedSeconds": start.elapsed().as_secs() })
                }
                Self::Result(result) => json!({ "state": "result", "result": result }),
                Self::Failed(error) => json!({ "state": "failed", "error": error }),
            }
        }
    }

    struct Preview {
        token: String,
        executable: PathBuf,
        version: String,
        created: Instant,
        output: String,
        details: Option<String>,
    }

    impl Preview {
        fn is_current(&self) -> bool {
            self.created.elapsed() < PREVIEW_TTL
        }

        fn response(&self) -> Value {
            let mut result = json!({ "output": self.output });
            if self.is_current() {
                result["token"] = json!(self.token);
            }
            if let Some(details) = &self.details {
                result["details"] = json!(details);
            }
            result
        }
    }

    struct Captured {
        code: i32,
        stdout: String,
        stderr: String,
        truncated: bool,
    }

    impl Captured {
        fn success(&self) -> bool {
            self.code == 0 && !self.truncated
        }

        fn log(&self) -> String {
            let stdout = clean_terminal_output(&self.stdout);
            let stderr = clean_terminal_output(&self.stderr);
            let mut output = [stdout.trim_end(), stderr.trim_end()]
                .into_iter()
                .filter(|text| !text.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            if self.truncated {
                output.push_str("\n输出超出了 Keyline 的显示上限。");
            }
            output
        }

        fn require_success(self, operation: &str) -> Result<Self, String> {
            if self.success() {
                return Ok(self);
            }
            let details = self.log();
            if details.is_empty() {
                Err(format!("{operation}失败（退出码 {}）。", self.code))
            } else {
                Err(format!(
                    "{operation}失败（退出码 {}）。\n{details}",
                    self.code
                ))
            }
        }

        fn result(self) -> Value {
            json!({ "code": self.code, "output": self.log() })
        }
    }

    fn clean_terminal_output(value: &str) -> String {
        let mut result = String::with_capacity(value.len());
        let mut characters = value.chars().peekable();
        while let Some(character) = characters.next() {
            if character == '\x1b' {
                match characters.peek() {
                    Some('[') => {
                        characters.next();
                        for next in characters.by_ref() {
                            if ('@'..='~').contains(&next) {
                                break;
                            }
                        }
                    }
                    Some(']') => {
                        characters.next();
                        while let Some(next) = characters.next() {
                            if next == '\x07'
                                || (next == '\x1b' && characters.next_if_eq(&'\\').is_some())
                            {
                                break;
                            }
                        }
                    }
                    _ => {}
                }
            } else if character == '\n' || character == '\t' || !character.is_control() {
                result.push(character);
            }
        }
        result
    }

    // Drain both streams even after hitting the display limit, so a busy child can exit.
    fn read_capped(stream: impl Read, limit: usize) -> io::Result<(String, bool)> {
        read_stream(stream, limit, None)
    }

    fn read_stream(
        mut stream: impl Read,
        limit: usize,
        updates: Option<&Channel<String>>,
    ) -> io::Result<(String, bool)> {
        let mut partial = Vec::new();
        let mut retained = Vec::new();
        let mut buffer = [0u8; 8192];
        let mut truncated = false;
        loop {
            let read = stream.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            let available = limit.saturating_sub(retained.len()).min(read);
            retained.extend_from_slice(&buffer[..available]);
            truncated |= available < read;
            if let Some(updates) = updates {
                for (index, segment) in buffer[..read].split(|byte| *byte == b'\n').enumerate() {
                    if index > 0 {
                        let line = clean_terminal_output(&String::from_utf8_lossy(&partial));
                        if !line.trim().is_empty() {
                            let _ = updates.send(line);
                        }
                        partial.clear();
                    }
                    let remaining = 4096usize.saturating_sub(partial.len());
                    partial.extend_from_slice(&segment[..segment.len().min(remaining)]);
                }
            }
        }
        Ok((String::from_utf8_lossy(&retained).into_owned(), truncated))
    }

    fn wait_for_child(
        child: &mut Child,
        timeout: Duration,
        cancelled: &dyn Fn() -> bool,
    ) -> io::Result<Option<ExitStatus>> {
        let started = Instant::now();
        loop {
            if let Some(status) = child.try_wait()? {
                return Ok(Some(status));
            }
            if cancelled() || started.elapsed() >= timeout {
                return Ok(None);
            }
            thread::sleep(Duration::from_millis(100));
        }
    }

    fn capture(command: Command, limit: usize) -> Result<Captured, String> {
        capture_until(command, limit, None)
    }

    fn capture_until(
        command: Command,
        limit: usize,
        timeout: Option<Duration>,
    ) -> Result<Captured, String> {
        capture_with_stdin(command, limit, timeout, Stdio::null())
    }

    fn capture_with_stdin(
        command: Command,
        limit: usize,
        timeout: Option<Duration>,
        input: Stdio,
    ) -> Result<Captured, String> {
        capture_controlled(
            command,
            limit,
            input,
            timeout.map(|limit| ProcessDeadline {
                timeout: limit,
                cancelled: &never_cancelled,
                message: "Mole 扫描超时。",
            }),
        )
    }

    fn never_cancelled() -> bool {
        false
    }

    fn ensure_active(cancelled: &dyn Fn() -> bool) -> Result<(), String> {
        if cancelled() {
            return Err("操作已停止。".into());
        }
        Ok(())
    }

    fn capture_read(
        command: Command,
        limit: usize,
        timeout: Duration,
        cancelled: &dyn Fn() -> bool,
        timeout_message: &'static str,
    ) -> Result<Captured, String> {
        capture_controlled(
            command,
            limit,
            Stdio::null(),
            Some(ProcessDeadline {
                timeout,
                cancelled,
                message: timeout_message,
            }),
        )
    }

    struct ProcessDeadline<'a> {
        timeout: Duration,
        cancelled: &'a dyn Fn() -> bool,
        message: &'static str,
    }

    fn capture_controlled(
        command: Command,
        limit: usize,
        input: Stdio,
        control: Option<ProcessDeadline<'_>>,
    ) -> Result<Captured, String> {
        capture_streamed(command, limit, input, control, None, None)
    }

    fn capture_streamed(
        mut command: Command,
        limit: usize,
        input: Stdio,
        control: Option<ProcessDeadline<'_>>,
        stdout_updates: Option<&Channel<String>>,
        stderr_updates: Option<&Channel<String>>,
    ) -> Result<Captured, String> {
        if let Some(control) = &control {
            ensure_active(control.cancelled)?;
            command.process_group(0);
        }
        let mut child = command
            .stdin(input)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(friendly)?;
        let stdout = child.stdout.take().expect("stdout is piped");
        let stderr = child.stderr.take().expect("stderr is piped");
        thread::scope(|scope| {
            let stdout = scope.spawn(move || read_stream(stdout, limit, stdout_updates));
            let stderr = scope.spawn(move || read_stream(stderr, LOG_LIMIT, stderr_updates));
            let (status, interrupted) = match &control {
                Some(control) => {
                    match wait_for_child(&mut child, control.timeout, control.cancelled)
                        .map_err(friendly)?
                    {
                        Some(status) => (status, false),
                        None => {
                            // Stop read-only subprocess descendants too so open pipes cannot block cleanup.
                            let group = -(child.id() as libc::pid_t);
                            unsafe { libc::kill(group, libc::SIGTERM) };
                            let stopped = wait_for_child(
                                &mut child,
                                Duration::from_secs(2),
                                &never_cancelled,
                            )
                            .map_err(friendly)?;
                            unsafe { libc::kill(group, libc::SIGKILL) };
                            (
                                stopped
                                    .map(Ok)
                                    .unwrap_or_else(|| child.wait())
                                    .map_err(friendly)?,
                                true,
                            )
                        }
                    }
                }
                None => (child.wait().map_err(friendly)?, false),
            };
            let (stdout, stdout_truncated) = stdout
                .join()
                .map_err(|_| "无法读取命令输出。")?
                .map_err(friendly)?;
            let (stderr, stderr_truncated) = stderr
                .join()
                .map_err(|_| "无法读取命令错误输出。")?
                .map_err(friendly)?;
            let captured = Captured {
                code: status.code().unwrap_or(-1),
                stdout,
                stderr,
                truncated: stdout_truncated || stderr_truncated,
            };
            if let Some(control) = control {
                ensure_active(control.cancelled)?;
                if interrupted {
                    return Err(format!("{}\n{}", control.message, captured.log()));
                }
            }
            Ok(captured)
        })
    }

    fn configure(command: &mut Command) {
        command
            .current_dir("/")
            .env("PATH", PATH)
            .env("TERM", "dumb")
            .env("NO_COLOR", "1");
    }

    fn accessible_file(path: &Path) -> bool {
        fs::metadata(path)
            .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
    }

    fn terminal_script(body: &str) -> Result<(), String> {
        let mut file = tempfile::Builder::new()
            .prefix("keyline-")
            .suffix(".command")
            .tempfile()
            .map_err(friendly)?;
        file.as_file()
            .set_permissions(fs::Permissions::from_mode(0o700))
            .map_err(friendly)?;
        writeln!(
            file,
            "#!/bin/bash\ncleanup() {{ /bin/rm -f -- \"$0\"; }}\ntrap cleanup EXIT\n{body}"
        )
        .map_err(friendly)?;
        file.flush().map_err(friendly)?;
        let (file, path) = file.keep().map_err(friendly)?;
        drop(file);
        let result = Command::new("/usr/bin/open")
            .args(["-a", "/System/Applications/Utilities/Terminal.app"])
            .arg(&path)
            .status();
        match result {
            Ok(status) if status.success() => Ok(()),
            other => {
                let _ = fs::remove_file(path);
                match other {
                    Err(error) => Err(friendly(error)),
                    _ => Err("无法在终端启动命令。".into()),
                }
            }
        }
    }

    fn installer(url: &str) -> Result<(), String> {
        terminal_script(&format!(
            "script=$(/usr/bin/curl --proto '=https' -fsSL '{url}') || exit $?\n/bin/bash -c \"$script\""
        ))
    }

    fn brew_terminal_body(result: &Path, command: &str) -> Result<String, String> {
        let path = result
            .to_str()
            .ok_or("终端结果路径无效。")?
            .replace('\'', "'\\''");
        Ok(format!(
            r#"result='{path}'
status=129
record_status() {{
    if [ -d "${{result%/*}}" ]; then
        (umask 077; printf '%s\n' "$status" > "$result.tmp") &&
            /bin/mv -f -- "$result.tmp" "$result"
    fi
}}
trap 'record_status; cleanup' EXIT
trap 'status=130; exit "$status"' INT
trap 'status=129; exit "$status"' HUP
trap 'status=143; exit "$status"' TERM
export PATH='{PATH}' HOMEBREW_NO_ANALYTICS=1 HOMEBREW_NO_INSTALL_CLEANUP=1
cd /
{command}
status=$?
printf '\nHomebrew 退出码：%s\n' "$status"
exit "$status""#
        ))
    }

    fn terminal_brew(command: &str) -> Result<Value, String> {
        let directory = tempfile::tempdir().map_err(friendly)?;
        let result = directory.path().join("result");
        let body = brew_terminal_body(&result, command)?;
        terminal_script(&body)?;
        let started = Instant::now();
        while started.elapsed() < TERMINAL_TIMEOUT {
            match fs::read_to_string(&result) {
                Ok(text) => {
                    let code: i32 = text
                        .trim()
                        .parse()
                        .map_err(|_| "终端返回了无效的退出码。")?;
                    return Ok(json!({
                        "code": code,
                        "output": if code == 0 { "操作已完成。详细输出可在终端查看。" }
                            else { "操作未完成。详细输出可在终端查看。" },
                    }));
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    thread::sleep(Duration::from_millis(250));
                }
                Err(error) => return Err(friendly(error)),
            }
        }
        Ok(json!({ "started": true }))
    }

    fn mole_installation() -> Option<(PathBuf, String)> {
        ["/opt/homebrew/bin", "/usr/local/bin"]
            .into_iter()
            .map(PathBuf::from)
            .chain(env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/bin")))
            .flat_map(|directory| ["mo", "mole"].map(|name| directory.join(name)))
            .filter(|path| accessible_file(path))
            .find_map(|path| mole_version(&path).map(|version| (path, version)))
    }

    fn mole_command(
        path: &Path,
        args: &[&str],
        timeout: Option<Duration>,
    ) -> Result<Captured, String> {
        capture_until(mole_process(path, args), LOG_LIMIT, timeout)
    }

    fn mole_process(path: &Path, args: &[&str]) -> Command {
        let mut command = Command::new(path);
        configure(&mut command);
        command.env("PATH", mole_path());
        command.env_remove("MOLE_DRY_RUN").args(args);
        command
    }

    fn mole_path() -> std::ffi::OsString {
        // Finder-launched apps do not inherit Bun's standard per-user bin directory.
        // Mole can use Bun's own cache handling when the installed tool is visible.
        if let Some(bun_dir) = env::var_os("HOME")
            .map(|home| PathBuf::from(home).join(".bun/bin"))
            .filter(|directory| directory.is_absolute() && accessible_file(&directory.join("bun")))
        {
            if let Ok(path) = env::join_paths(env::split_paths(PATH).chain([bun_dir])) {
                return path;
            }
        }
        PATH.into()
    }

    fn mole_version(path: &Path) -> Option<String> {
        let output = mole_command(path, &["--version"], Some(Duration::from_secs(3))).ok()?;
        if !output.success() {
            return None;
        }
        clean_terminal_output(&output.stdout)
            .lines()
            .filter_map(|line| line.trim().strip_prefix("Mole version "))
            .find(|version| version.as_bytes().first().is_some_and(u8::is_ascii_digit))
            .map(str::to_owned)
    }

    fn mole_has_slim(path: &Path) -> bool {
        mole_command(path, &["--help"], Some(Duration::from_secs(3))).is_ok_and(|output| {
            output.success()
                && clean_terminal_output(&output.stdout).lines().any(|line| {
                    let mut words = line.split_whitespace();
                    matches!(words.next(), Some("mo" | "mole")) && words.next() == Some("slim")
                })
        })
    }

    fn mole_inspection_args(
        view: MoleInspection,
        directory: Option<&str>,
    ) -> Result<Vec<&str>, String> {
        match (view, directory) {
            (MoleInspection::Analyze, path) => {
                let mut args = vec!["analyze", "--json"];
                if let Some(path) = path {
                    if path.contains('\0')
                        || !Path::new(path).is_absolute()
                        || !Path::new(path).is_dir()
                    {
                        return Err("此目录已不可用，请重新选择。".into());
                    }
                    args.push(path);
                }
                Ok(args)
            }
            (MoleInspection::Monitor, None) => Ok(vec!["status", "--json"]),
            (MoleInspection::History, None) => Ok(vec!["history", "--json", "--limit", "200"]),
            _ => Err("此功能不接受目录参数。".into()),
        }
    }

    struct MoleTerminalAction {
        args: &'static [&'static str],
        name: &'static str,
        confirm_text: Option<&'static str>,
        can_preview: bool,
    }

    impl MoleTool {
        fn terminal_action(self) -> MoleTerminalAction {
            let (args, name, confirm_text, can_preview): (&[_], _, _, _) = match self {
                Self::Analyze => (&["analyze"], "磁盘分析", None, false),
                Self::Monitor => (&["status"], "系统状态", None, false),
                Self::History => (&["history"], "操作历史", None, false),
                Self::Uninstall => (&["uninstall"], "卸载应用", Some("Mole 会在终端显示应用列表。请核对应用和关联文件，再确认卸载。"), true),
                Self::Purge => (&["purge"], "清理构建产物", Some("Mole 会重新扫描项目目录。请在终端核对要移除的构建产物。"), true),
                Self::Installer => (&["installer"], "清理安装包", Some("Mole 会在终端显示候选安装包。请核对所选文件后再确认删除。"), true),
                Self::Optimize => (&["optimize"], "优化系统", Some("确认后 Mole 将在终端运行系统维护，可能刷新缓存和系统服务，并请求管理员权限。"), true),
                Self::Slim => (&["slim"], "应用精简", Some("Mole 将在终端处理通用应用中的未使用架构。请先核对预览，应用更新后可能还原这些内容。"), true),
                Self::CleanWhitelist => (&["clean", "--whitelist"], "清理保护规则", None, false),
                Self::OptimizeWhitelist => (&["optimize", "--whitelist"], "优化保护规则", None, false),
                Self::PurgePaths => (&["purge", "--paths"], "项目扫描目录", None, false),
                Self::TouchId => (&["touchid"], "sudo 的 Touch ID", Some("Mole 将在终端打开 Touch ID 设置，其中的修改需要管理员授权。"), false),
                Self::Completion => (&["completion"], "终端自动补全", Some("Mole 将在终端打开补全设置，其中的修改会写入你的 Shell 配置。"), true),
                Self::Update => (&["update"], "更新 Mole", Some("Mole 将在终端使用当前安装方式检查并应用更新。"), false),
                Self::Remove => (&["remove"], "移除 Mole", Some("Mole 将在终端启动自卸载流程。确认后，本机的 Mole 命令将不可用。"), true),
            };
            MoleTerminalAction {
                args,
                name,
                confirm_text,
                can_preview,
            }
        }
    }

    fn mole_terminal_body(path: &Path, args: &[&str]) -> Result<String, String> {
        let path = path
            .to_str()
            .ok_or("Mole 路径无效。")?
            .replace('\'', "'\\''");
        let search_path = mole_path().to_string_lossy().replace('\'', "'\\''");
        // Arguments are exclusively fixed command names and flags from the allowlist.
        Ok(format!(
            "export PATH='{search_path}'\nunset MOLE_DRY_RUN MOLE_PURGE_YES\ncd /\n'{path}' {}",
            args.join(" ")
        ))
    }

    fn mole_details(output: &str, started: SystemTime) -> Option<String> {
        if !output.contains("Detailed file list:") {
            return None;
        }
        let path = PathBuf::from(env::var_os("HOME")?).join(".config/mole/clean-list.txt");
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .ok()?;
        let metadata = file.metadata().ok()?;
        if !metadata.is_file()
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.len() > LOG_LIMIT as u64
            || metadata.modified().ok()? < started
        {
            return None;
        }
        let (text, truncated) = read_capped(file, LOG_LIMIT).ok()?;
        (!truncated).then(|| clean_terminal_output(&text))
    }

    // Mole publishes these paths during its own scan. Observe only fresh,
    // user-owned regular files and read a small tail for display.
    fn watch_scan_paths<T>(
        path: Option<PathBuf>,
        updates: Option<&Channel<String>>,
        append_only: bool,
        scan: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let (Some(path), Some(updates)) = (path, updates) else {
            return scan();
        };
        let started = SystemTime::now();
        let (stop, stopped) = mpsc::channel::<()>();
        thread::scope(|scope| {
            scope.spawn(move || {
                let mut previous_file = None;
                let mut previous_paths = Vec::new();
                let interval = Duration::from_millis(240);
                while matches!(
                    stopped.recv_timeout(interval),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    let Ok(mut file) = OpenOptions::new()
                        .read(true)
                        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                        .open(&path)
                    else {
                        continue;
                    };
                    let Ok(metadata) = file.metadata() else {
                        continue;
                    };
                    let Ok(modified) = metadata.modified() else {
                        continue;
                    };
                    let version = (metadata.ino(), metadata.len(), modified);
                    if !metadata.is_file()
                        || metadata.uid() != unsafe { libc::geteuid() }
                        || modified < started
                        || previous_file == Some(version)
                    {
                        continue;
                    }
                    let skip_first = metadata.len() > 8192;
                    if file
                        .seek(SeekFrom::Start(metadata.len().saturating_sub(8192)))
                        .is_err()
                    {
                        continue;
                    }
                    let Ok((tail, _)) = read_capped(file.take(8192), 8192) else {
                        continue;
                    };
                    previous_file = Some(version);
                    let tail = if skip_first {
                        tail.split_once('\n').map_or("", |(_, rest)| rest)
                    } else {
                        &tail
                    };
                    let paths: Vec<_> = tail
                        .lines()
                        .filter_map(|line| {
                            let item = if append_only {
                                line.rsplit_once("  # ").map_or(line, |(path, _)| path)
                            } else {
                                line
                            };
                            (item.starts_with("/") && !item.chars().any(char::is_control))
                                .then_some(item)
                        })
                        .rev()
                        .take(if append_only { 3 } else { 1 })
                        .collect();
                    let label = if append_only {
                        "最近发现"
                    } else {
                        "正在扫描"
                    };
                    for item in paths
                        .iter()
                        .rev()
                        .filter(|item| !previous_paths.iter().any(|previous| previous == **item))
                    {
                        let _ = updates.send(format!("{label}: {item}"));
                    }
                    previous_paths = paths.into_iter().map(str::to_owned).collect();
                }
            });
            let result = scan();
            drop(stop);
            result
        })
    }

    fn scan_mole(
        cancelled: &dyn Fn() -> bool,
        updates: Option<&Channel<String>>,
    ) -> Result<Preview, String> {
        let (path, version) = mole_installation().ok_or("请先安装 Mole。")?;
        let started = SystemTime::now();
        let progress_path =
            env::var_os("HOME").map(|home| PathBuf::from(home).join(".config/mole/clean-list.txt"));
        let output = watch_scan_paths(progress_path, updates, true, || {
            capture_streamed(
                mole_process(&path, &["clean", "--dry-run"]),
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
        })?
        .require_success("扫描 Mole 清理项目")?
        .log();
        let details = mole_details(&output, started);
        if output.is_empty() && details.as_deref().is_none_or(str::is_empty) {
            return Err("未收到扫描结果，请重新扫描。".into());
        }
        Ok(Preview {
            token: Uuid::new_v4().to_string(),
            executable: path,
            version,
            created: Instant::now(),
            output,
            details,
        })
    }

    fn run_mole_scan(
        cleanup: &Mutex<MoleCleanup>,
        scan: impl FnOnce() -> Result<Preview, String>,
    ) -> Result<Value, String> {
        *cleanup.lock().map_err(friendly)? = MoleCleanup::Scanning(Instant::now());
        let outcome = scan();
        let mut state = cleanup.lock().map_err(friendly)?;
        match outcome {
            Ok(preview) => {
                let response = preview.response();
                *state = MoleCleanup::Preview(preview);
                Ok(response)
            }
            Err(error) => {
                *state = MoleCleanup::Failed(error.clone());
                Err(error)
            }
        }
    }

    pub(super) fn mole(
        window: &WebviewWindow,
        request: MoleRequest,
        cancelled: &dyn Fn() -> bool,
        updates: Option<&Channel<String>>,
    ) -> Result<Value, String> {
        ensure_active(cancelled)?;
        let app = window.app_handle();
        check_tool_capability(app, MOLE_ID, ToolCapability::MoleManage)?;
        let _operation = match request {
            MoleRequest::Status
            | MoleRequest::CleanupState
            | MoleRequest::TaskInventory {
                task: MoleTask::Uninstall,
                refresh: Some(_),
                ..
            }
            | MoleRequest::Inspect {
                view: MoleInspection::Monitor | MoleInspection::History,
                ..
            } => None,
            _ => Some(
                MOLE_OPERATION
                    .try_lock()
                    .map_err(|_| "已有 Mole 操作正在进行。")?,
            ),
        };
        match request {
            MoleRequest::Status => match mole_installation() {
                Some((path, version)) => Ok(
                    json!({ "installed": true, "version": version, "path": path, "canSlim": mole_slim::script_for(&path).is_some() && mole_slim::apple_silicon() }),
                ),
                None => Ok(json!({ "installed": false })),
            },
            MoleRequest::CleanupState => Ok(MOLE_CLEANUP.lock().map_err(friendly)?.snapshot()),
            MoleRequest::Install => {
                if mole_installation().is_some() {
                    return Err("Mole 已安装，请刷新状态。".into());
                }
                if !confirm(
                    window,
                    "安装 Mole？",
                    "将在终端打开 Mole 官方安装流程。安装后返回 Keyline 刷新状态。",
                    "打开终端",
                )? {
                    return Ok(json!({ "cancelled": true }));
                }
                check_tool_capability(app, MOLE_ID, ToolCapability::MoleManage)?;
                ensure_active(cancelled)?;
                installer(MOLE_INSTALLER)?;
                Ok(json!({ "started": true }))
            }
            MoleRequest::Preview => run_mole_scan(&MOLE_CLEANUP, || scan_mole(cancelled, updates)),
            MoleRequest::Clean { token } => {
                let expired = "清理预览已失效，请重新扫描。";
                let (path, version, created) = match &*MOLE_CLEANUP.lock().map_err(friendly)? {
                    MoleCleanup::Preview(preview)
                        if preview.token == token && preview.is_current() =>
                    {
                        (
                            preview.executable.clone(),
                            preview.version.clone(),
                            preview.created,
                        )
                    }
                    _ => return Err(expired.into()),
                };
                if mole_version(&path).as_deref() != Some(version.as_str()) {
                    return Err(expired.into());
                }
                if !confirm(
                    window,
                    "确认运行 Mole 清理？",
                    "Mole 会重新检查当前可清理的项目后执行。磁盘内容变化时，结果可能与预览不同。",
                    "确认清理",
                )? {
                    return Ok(json!({ "cancelled": true }));
                }
                check_tool_capability(app, MOLE_ID, ToolCapability::MoleManage)?;
                if created.elapsed() >= PREVIEW_TTL
                    || mole_version(&path).as_deref() != Some(version.as_str())
                {
                    return Err(expired.into());
                }
                ensure_active(cancelled)?;
                *MOLE_CLEANUP.lock().map_err(friendly)? = MoleCleanup::Cleaning(Instant::now());
                let outcome = mole_command(&path, &["clean"], None).map(Captured::result);
                *MOLE_CLEANUP.lock().map_err(friendly)? = match &outcome {
                    Ok(result) => MoleCleanup::Result(result.clone()),
                    Err(error) => MoleCleanup::Failed(error.clone()),
                };
                outcome
            }
            MoleRequest::Inspect { view, path } => {
                let args = mole_inspection_args(view, path.as_deref())?;
                if args.first() == Some(&"analyze") {
                    if let Some(updates) = updates {
                        let target = path.as_deref().unwrap_or("本机磁盘");
                        let _ = updates.send(format!("正在读取磁盘占用: {target}"));
                    }
                }
                let (path, _) = mole_installation().ok_or("请先安装 Mole。")?;
                let output = capture_until(
                    mole_process(&path, &args),
                    INVENTORY_LIMIT,
                    Some(Duration::from_secs(4 * 60)),
                )?
                .require_success("读取 Mole 数据")?;
                let data: Value = serde_json::from_str(&output.stdout)
                    .map_err(|_| "Mole 返回的内容无法解析。可在终端查看。")?;
                if !data.is_object() {
                    return Err("Mole 返回的数据格式不受支持。可在终端查看。".into());
                }
                Ok(data)
            }
            MoleRequest::ChooseFolder => {
                let dialogs = app.state::<files::FileSaveState>();
                let slot = files::window_slot(window.label()).ok_or("主窗口不可用。")?;
                let _dialog = dialogs.begin(slot)?;
                let chosen = files::pick_folder(window, "选择要分析的目录")?;
                Ok(json!(chosen))
            }
            MoleRequest::PreviewOptimization => {
                let (path, _) = mole_installation().ok_or("请先安装 Mole。")?;
                Ok(
                    mole_command(&path, &["optimize", "--dry-run"], Some(MOLE_SCAN_TIMEOUT))?
                        .require_success("预览系统优化")?
                        .result(),
                )
            }
            MoleRequest::Optimize => {
                let (path, _) = mole_installation().ok_or("请先安装 Mole。")?;
                ensure_active(cancelled)?;
                let outcome = capture_streamed(
                    mole_process(&path, &["optimize"]),
                    LOG_LIMIT,
                    Stdio::null(),
                    None,
                    updates,
                    None,
                )?;
                let mut cleanup = MOLE_CLEANUP.lock().map_err(friendly)?;
                if matches!(*cleanup, MoleCleanup::Preview(_)) {
                    *cleanup = MoleCleanup::Idle;
                }
                Ok(outcome.result())
            }
            MoleRequest::SlimScan => mole_slim::scan(updates),
            MoleRequest::SlimApply { token, paths } => {
                let result = mole_slim::apply(window, &token, &paths, cancelled, updates)?;
                if result.get("cancelled").is_none() {
                    let mut cleanup = MOLE_CLEANUP.lock().map_err(friendly)?;
                    if matches!(*cleanup, MoleCleanup::Preview(_)) {
                        *cleanup = MoleCleanup::Idle;
                    }
                }
                Ok(result)
            }
            MoleRequest::TaskInventory {
                task,
                include_icons,
                refresh,
            } => mole_tasks::inventory(
                app,
                task,
                include_icons.unwrap_or(true),
                refresh,
                cancelled,
                updates,
            ),
            MoleRequest::TaskPreview { task, target } => {
                mole_tasks::preview(task, target.as_deref(), cancelled, updates)
            }
            MoleRequest::TaskApply { token, task } => {
                let result = mole_tasks::apply(window, &token, task, cancelled)?;
                if result.get("code").is_some() {
                    let mut cleanup = MOLE_CLEANUP.lock().map_err(friendly)?;
                    if matches!(*cleanup, MoleCleanup::Preview(_)) {
                        *cleanup = MoleCleanup::Idle;
                    }
                }
                Ok(result)
            }
            MoleRequest::Open { tool, mode } => {
                let action = tool.terminal_action();
                let (path, _) = mole_installation().ok_or("请先安装 Mole。")?;
                if matches!(tool, MoleTool::Slim) && !mole_has_slim(&path) {
                    return Err("当前版本的 Mole 未提供应用精简。".into());
                }
                let mut args = action.args.to_vec();
                if mode == MoleMode::Preview {
                    if !action.can_preview {
                        return Err("此功能没有独立的预览命令。".into());
                    }
                    args.push("--dry-run");
                } else if let Some(description) = action.confirm_text {
                    if !confirm(
                        window,
                        &format!("{}？", action.name),
                        description,
                        "打开终端",
                    )? {
                        return Ok(json!({ "cancelled": true }));
                    }
                }
                check_tool_capability(app, MOLE_ID, ToolCapability::MoleManage)?;
                terminal_script(&mole_terminal_body(&path, &args)?)?;
                if mode == MoleMode::Run && action.confirm_text.is_some() {
                    let mut cleanup = MOLE_CLEANUP.lock().map_err(friendly)?;
                    if matches!(*cleanup, MoleCleanup::Preview(_)) {
                        *cleanup = MoleCleanup::Idle;
                    }
                }
                Ok(json!({ "started": true }))
            }
        }
    }

    impl BrewInstallation {
        fn path(self) -> &'static str {
            match self {
                Self::AppleSilicon => "/opt/homebrew/bin/brew",
                Self::Intel => "/usr/local/bin/brew",
            }
        }

        fn id(self) -> &'static str {
            match self {
                Self::AppleSilicon => "apple-silicon",
                Self::Intel => "intel",
            }
        }

        fn available(self) -> bool {
            accessible_file(Path::new(self.path()))
        }

        fn command(self, apple_silicon: bool) -> Command {
            if apple_silicon {
                let mut command = Command::new("/usr/bin/arch");
                let architecture = match self {
                    Self::AppleSilicon => "-arm64",
                    Self::Intel => "-x86_64",
                };
                command.args([architecture, self.path()]);
                command
            } else {
                Command::new(self.path())
            }
        }
    }

    impl BrewAction {
        fn command(self) -> &'static str {
            match self {
                Self::Install => "install",
                Self::Upgrade => "upgrade",
                Self::Uninstall => "uninstall",
            }
        }

        fn label(self) -> &'static str {
            match self {
                Self::Install => "安装",
                Self::Upgrade => "升级",
                Self::Uninstall => "卸载",
            }
        }
    }

    impl BrewKind {
        fn flag(self) -> &'static str {
            match self {
                Self::Formula => "--formula",
                Self::Cask => "--cask",
            }
        }
    }

    fn apple_silicon() -> bool {
        cfg!(target_arch = "aarch64")
            || Command::new("/usr/sbin/sysctl")
                .args(["-n", "hw.optional.arm64"])
                .output()
                .is_ok_and(|output| output.status.success() && output.stdout.starts_with(b"1"))
    }

    fn brew_command(
        installation: BrewInstallation,
        apple_silicon: bool,
        args: &[&str],
        read_only: bool,
    ) -> Command {
        let mut command = installation.command(apple_silicon);
        configure(&mut command);
        command
            .env("HOMEBREW_NO_ANALYTICS", "1")
            .env("HOMEBREW_NO_INSTALL_CLEANUP", "1")
            .args(args);
        if read_only {
            command.env("HOMEBREW_NO_AUTO_UPDATE", "1");
        }
        command
    }

    fn valid_package(name: &str) -> bool {
        let mut parts = name.split('/');
        let valid = |part: &str| {
            part.as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"@+._-".contains(&b))
        };
        if name.len() > 200 || !parts.next().is_some_and(valid) {
            return false;
        }
        match (parts.next(), parts.next(), parts.next()) {
            (None, None, None) => true,
            (Some(owner), Some(package), None) => valid(owner) && valid(package),
            _ => false,
        }
    }

    pub(super) fn homebrew(
        window: &WebviewWindow,
        request: HomebrewRequest,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Value, String> {
        ensure_active(cancelled)?;
        let app = window.app_handle();
        check_tool_capability(app, HOMEBREW_ID, ToolCapability::HomebrewManage)?;
        let _operation = BREW_OPERATION
            .try_lock()
            .map_err(|_| "已有 Homebrew 操作正在进行。")?;
        let apple_silicon = apple_silicon();
        let mut candidates = [BrewInstallation::AppleSilicon, BrewInstallation::Intel];
        if !apple_silicon {
            candidates.reverse();
        }

        match request {
            HomebrewRequest::Status => {
                let mut installations = Vec::new();
                for installation in candidates.into_iter().filter(|item| item.available()) {
                    let version = capture_read(
                        brew_command(installation, apple_silicon, &["--version"], true),
                        LOG_LIMIT,
                        BREW_READ_TIMEOUT,
                        cancelled,
                        "读取 Homebrew 版本超时。",
                    )
                    .and_then(|output| output.require_success("读取 Homebrew 版本"))
                    .map(|output| {
                        output
                            .log()
                            .lines()
                            .next()
                            .unwrap_or_default()
                            .trim()
                            .to_owned()
                    });
                    ensure_active(cancelled)?;
                    let available = version.is_ok();
                    let version = version.unwrap_or_else(|_| "版本不可用".into());
                    let item = json!({ "id": installation.id(), "path": installation.path(), "version": version });
                    installations.push((available, item));
                }
                installations.sort_by_key(|(available, _)| !available);
                let installations: Vec<_> =
                    installations.into_iter().map(|(_, item)| item).collect();
                match installations.first() {
                    Some(preferred) => Ok(json!({
                        "installed": true, "preferredId": preferred["id"], "path": preferred["path"],
                        "version": preferred["version"], "installations": installations,
                    })),
                    None => Ok(json!({ "installed": false, "installations": [] })),
                }
            }
            HomebrewRequest::Install => {
                if candidates.iter().any(|item| item.available()) {
                    return Err("Homebrew 已安装，请刷新状态。".into());
                }
                if !confirm(
                    window,
                    "安装 Homebrew？",
                    "将在终端打开 Homebrew 官方安装流程。终端会显示安装位置和权限要求。",
                    "打开终端",
                )? {
                    return Ok(json!({ "cancelled": true }));
                }
                check_tool_capability(app, HOMEBREW_ID, ToolCapability::HomebrewManage)?;
                ensure_active(cancelled)?;
                installer(BREW_INSTALLER)?;
                Ok(json!({ "started": true }))
            }
            HomebrewRequest::Inventory { installation_id } => {
                if !installation_id.available() {
                    return Err("找不到所选的 Homebrew，请刷新安装状态。".into());
                }
                let installed = capture_read(
                    brew_command(
                        installation_id,
                        apple_silicon,
                        &["info", "--json=v2", "--installed"],
                        true,
                    ),
                    INVENTORY_LIMIT,
                    BREW_READ_TIMEOUT,
                    cancelled,
                    "读取已安装软件包超时。",
                )?
                .require_success("读取已安装软件包")?
                .stdout;
                let outdated = capture_read(
                    brew_command(
                        installation_id,
                        apple_silicon,
                        &["outdated", "--json=v2"],
                        true,
                    ),
                    INVENTORY_LIMIT,
                    BREW_READ_TIMEOUT,
                    cancelled,
                    "读取可更新软件包超时。",
                )
                .and_then(|output| output.require_success("读取可更新软件包"));
                ensure_active(cancelled)?;
                match outdated {
                    Ok(outdated) => {
                        Ok(json!({ "installed": installed, "outdated": outdated.stdout }))
                    }
                    Err(error) => Ok(
                        json!({ "installed": installed, "outdated": "", "outdatedError": error }),
                    ),
                }
            }
            HomebrewRequest::Change {
                installation_id,
                action,
                kind,
                name,
            } => {
                if !installation_id.available() {
                    return Err("找不到所选的 Homebrew，请刷新安装状态。".into());
                }
                if !valid_package(&name) {
                    return Err("软件包名称无效。".into());
                }
                let label = action.label();
                if !confirm(
                    window,
                    &format!("{label} {name}？"),
                    &format!(
                        "将使用 {} {} Homebrew 软件包 {}。",
                        installation_id.path(),
                        label,
                        name
                    ),
                    label,
                )? {
                    return Ok(json!({ "cancelled": true }));
                }
                check_tool_capability(app, HOMEBREW_ID, ToolCapability::HomebrewManage)?;
                let args = [action.command(), kind.flag(), "--", &name];
                ensure_active(cancelled)?;
                if matches!(kind, BrewKind::Cask) {
                    let architecture = if apple_silicon {
                        match installation_id {
                            BrewInstallation::AppleSilicon => "/usr/bin/arch -arm64 ",
                            BrewInstallation::Intel => "/usr/bin/arch -x86_64 ",
                        }
                    } else {
                        ""
                    };
                    // An installer package may need to prompt for an administrator password.
                    // Every interpolated field is constant or passes the package-name grammar.
                    return terminal_brew(&format!(
                        "{architecture}'{}' {} {} -- '{name}'",
                        installation_id.path(),
                        action.command(),
                        kind.flag(),
                    ));
                }
                Ok(capture(
                    brew_command(installation_id, apple_silicon, &args, false),
                    LOG_LIMIT,
                )?
                .result())
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn package_names_accept_taps_and_reject_arguments_and_paths() {
            for name in [
                "ripgrep",
                "openssl@3",
                "homebrew/cask/visual-studio-code",
                "user/tap/libc++",
            ] {
                assert!(valid_package(name));
            }
            for name in [
                "",
                "--force",
                "/tmp/example.rb",
                "../tap/example",
                "./example",
                "x;a",
                "x y",
                "x/y",
                "x/y/z/z",
            ] {
                assert!(!valid_package(name));
            }
        }

        #[test]
        fn utility_requests_match_sdk_and_reject_extra_parameters() {
            assert!(matches!(
                serde_json::from_value::<HomebrewRequest>(json!({
                    "operation": "change",
                    "installationId": "apple-silicon",
                    "action": "upgrade",
                    "kind": "formula",
                    "name": "git"
                })).unwrap(),
                HomebrewRequest::Change {
                    installation_id: BrewInstallation::AppleSilicon,
                    action: BrewAction::Upgrade,
                    kind: BrewKind::Formula,
                    name,
                } if name == "git"
            ));
            assert!(serde_json::from_value::<HomebrewRequest>(json!({
                "operation": "inventory", "installationId": "/tmp/brew"
            }))
            .is_err());
            assert!(serde_json::from_value::<MoleRequest>(json!({
                "operation": "clean", "token": "token", "args": ["--force"]
            }))
            .is_err());
        }

        #[test]
        fn mole_workbench_accepts_only_known_operations_and_scoped_paths() {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().to_str().unwrap();
            assert_eq!(
                mole_inspection_args(MoleInspection::Analyze, Some(path)).unwrap(),
                ["analyze", "--json", path]
            );
            assert!(mole_inspection_args(MoleInspection::Analyze, Some("--debug")).is_err());
            assert!(mole_inspection_args(MoleInspection::History, Some(path)).is_err());
            assert!(matches!(
                serde_json::from_value::<MoleRequest>(json!({
                    "operation": "open", "tool": "touchId", "mode": "run"
                }))
                .unwrap(),
                MoleRequest::Open {
                    tool: MoleTool::TouchId,
                    mode: MoleMode::Run
                }
            ));
            for invalid in [
                json!({ "operation": "open", "tool": "/bin/sh", "mode": "run" }),
                json!({ "operation": "open", "tool": "uninstall", "mode": "force" }),
                json!({ "operation": "open", "tool": "purge", "mode": "run", "args": ["--yes"] }),
            ] {
                assert!(serde_json::from_value::<MoleRequest>(invalid).is_err());
            }
        }

        #[test]
        fn mole_scan_can_be_read_from_another_view_before_and_after_completion() {
            use std::sync::mpsc;

            let cleanup = Mutex::new(MoleCleanup::Idle);
            thread::scope(|scope| {
                let (started, running) = mpsc::sync_channel(0);
                let (finish, wait) = mpsc::sync_channel(0);
                let cleanup_ref = &cleanup;
                let scan = scope.spawn(move || {
                    run_mole_scan(cleanup_ref, || {
                        started.send(()).unwrap();
                        wait.recv().unwrap();
                        Ok(Preview {
                            token: "same-preview".into(),
                            executable: "/opt/homebrew/bin/mo".into(),
                            version: "1.73.0".into(),
                            created: Instant::now(),
                            output: "Potential space: 2 MB".into(),
                            details: Some("candidate list".into()),
                        })
                    })
                });
                running.recv().unwrap();
                let during = cleanup.try_lock().map(|state| state.snapshot());
                finish.send(()).unwrap();
                let during = during.expect("status must be available while scanning");
                assert_eq!(during["state"], "scanning");
                assert!(during["elapsedSeconds"].is_u64());

                let response = scan.join().unwrap().unwrap();
                let mut state = cleanup.lock().unwrap();
                assert_eq!(
                    state.snapshot(),
                    json!({ "state": "preview", "preview": response })
                );
                if let MoleCleanup::Preview(preview) = &mut *state {
                    preview.created = Instant::now() - PREVIEW_TTL;
                }
                assert_eq!(
                    state.snapshot(),
                    json!({
                        "state": "preview",
                        "preview": { "output": "Potential space: 2 MB", "details": "candidate list" }
                    })
                );
            });
        }

        #[test]
        fn failed_mole_scan_remains_visible_and_can_be_retried() {
            let cleanup = Mutex::new(MoleCleanup::Idle);
            assert!(run_mole_scan(&cleanup, || Err("扫描失败。\n日志详情".into())).is_err());
            assert_eq!(
                cleanup.lock().unwrap().snapshot(),
                json!({ "state": "failed", "error": "扫描失败。\n日志详情" })
            );
            run_mole_scan(&cleanup, || {
                Ok(Preview {
                    token: "retry".into(),
                    executable: "/opt/homebrew/bin/mo".into(),
                    version: "1.73.0".into(),
                    created: Instant::now(),
                    output: "retry output".into(),
                    details: None,
                })
            })
            .unwrap();
            assert_eq!(
                cleanup.lock().unwrap().snapshot()["preview"]["token"],
                "retry"
            );
        }

        #[test]
        fn mole_terminal_passes_preview_flags_and_quotes_the_executable() {
            let directory = tempfile::tempdir().unwrap();
            let executable = directory.path().join("mo test 'quote'");
            fs::write(&executable, "#!/bin/sh\nprintf '%s\\n' \"$@\"").unwrap();
            fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
            let action = MoleTool::Uninstall.terminal_action();
            assert!(action.can_preview);
            assert!(action.confirm_text.is_some());
            let mut args = action.args.to_vec();
            args.push("--dry-run");
            let mut command = Command::new("/bin/bash");
            command.args(["-c", &mole_terminal_body(&executable, &args).unwrap()]);
            assert_eq!(capture(command, 512).unwrap().log(), "uninstall\n--dry-run");
        }

        #[test]
        fn terminal_report_records_the_actual_exit_status() {
            let directory = tempfile::Builder::new()
                .prefix("keyline test' ")
                .tempdir()
                .unwrap();
            let result = directory.path().join("result");
            let body = brew_terminal_body(&result, "/bin/sh -c 'exit 7'").unwrap();
            let mut command = Command::new("/bin/bash");
            command.args(["-c", &format!("cleanup() {{ :; }}\n{body}")]);
            assert_eq!(capture(command, 512).unwrap().code, 7);
            assert_eq!(fs::read_to_string(result).unwrap().trim(), "7");
        }

        #[test]
        fn captures_exit_code_and_both_streams() {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", "printf preview; printf details >&2; exit 7"]);
            let result = capture(command, 512).unwrap();
            assert_eq!(result.code, 7);
            assert_eq!(result.log(), "preview\ndetails");
            assert!(!result.success());
        }

        #[test]
        fn timed_out_preview_unblocks_with_partial_output() {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", "printf progress; /bin/sleep 60 & wait"]);
            let error = capture_until(command, 512, Some(Duration::from_millis(300)))
                .err()
                .unwrap();
            assert!(error.contains("扫描超时"));
            assert!(error.contains("progress"));
        }

        #[test]
        fn cancelling_scan_terminates_read_only_process_group() {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", "printf progress; /bin/sleep 60 & wait"]);
            let started = Instant::now();
            let error = capture_read(
                command,
                512,
                Duration::from_secs(30),
                &|| started.elapsed() > Duration::from_millis(250),
                "fixture overdue",
            )
            .err()
            .unwrap();
            assert_eq!(error, "操作已停止。");
            assert!(started.elapsed() < Duration::from_secs(5));
        }

        #[test]
        fn capped_output_drains_stream_and_removes_control_sequences_from_display() {
            let (value, truncated) = read_capped("abcdef".as_bytes(), 3).unwrap();
            assert_eq!(value, "abc");
            assert!(truncated);
            assert_eq!(
                clean_terminal_output("\x1b[1m预览\x1b[0m\n\x1b]0;title\x07文件"),
                "预览\n文件"
            );
        }
    }
}
