use serde::Deserialize;
use serde_json::Value;
use tauri::WebviewWindow;

pub(super) const MOLE_ID: &str = "keyline.mole";
pub(super) const HOMEBREW_ID: &str = "keyline.homebrew";

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum MoleRequest {
    Status,
    Install,
    Preview,
    Clean { token: String },
}

#[derive(Clone, Copy, Deserialize)]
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
) -> Result<Value, String> {
    if window.label() != "launcher" || extension_id != MOLE_ID {
        return Err("此窗口或扩展无法访问 Mole。".into());
    }
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(move || macos::mole(&window, request))
        .await
        .map_err(super::friendly)?;

    #[cfg(not(target_os = "macos"))]
    {
        let _ = request;
        Err("Mole 扩展仅支持 macOS。".into())
    }
}

#[tauri::command]
pub async fn extension_homebrew(
    window: WebviewWindow,
    extension_id: String,
    request: HomebrewRequest,
) -> Result<Value, String> {
    if window.label() != "launcher" || extension_id != HOMEBREW_ID {
        return Err("此窗口或扩展无法访问 Homebrew。".into());
    }
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(move || macos::homebrew(&window, request))
        .await
        .map_err(super::friendly)?;

    #[cfg(not(target_os = "macos"))]
    {
        let _ = request;
        Err("此 Homebrew 扩展仅支持 macOS。".into())
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::{
        env,
        fs::{self, OpenOptions},
        io::{self, Read, Write},
        os::unix::{
            fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
            process::CommandExt,
        },
        path::{Path, PathBuf},
        process::{Child, Command, ExitStatus, Stdio},
        sync::Mutex,
        thread,
        time::{Duration, Instant, SystemTime},
    };

    use serde_json::{json, Value};
    use tauri::{Manager, WebviewWindow};
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    use uuid::Uuid;

    use super::{
        BrewAction, BrewInstallation, BrewKind, HomebrewRequest, MoleRequest, HOMEBREW_ID, MOLE_ID,
    };
    use crate::extensions::{check_tool_capability, files, friendly, ToolCapability};

    const PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";
    const LOG_LIMIT: usize = 1024 * 1024;
    const INVENTORY_LIMIT: usize = 16 * 1024 * 1024;
    const MOLE_SCAN_TIMEOUT: Duration = Duration::from_secs(14 * 60);
    const PREVIEW_TTL: Duration = Duration::from_secs(10 * 60);
    const TERMINAL_TIMEOUT: Duration = Duration::from_secs(28 * 60);
    const MOLE_INSTALLER: &str = "https://raw.githubusercontent.com/tw93/Mole/main/install.sh";
    const BREW_INSTALLER: &str =
        "https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh";

    static BREW_OPERATION: Mutex<()> = Mutex::new(());
    static MOLE_PREVIEW: Mutex<Option<Preview>> = Mutex::new(None);

    struct Preview {
        token: String,
        executable: PathBuf,
        created: Instant,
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
    fn read_capped(mut stream: impl Read, limit: usize) -> io::Result<(String, bool)> {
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
        }
        Ok((String::from_utf8_lossy(&retained).into_owned(), truncated))
    }

    fn wait_for_child(child: &mut Child, timeout: Duration) -> io::Result<Option<ExitStatus>> {
        let started = Instant::now();
        loop {
            if let Some(status) = child.try_wait()? {
                return Ok(Some(status));
            }
            if started.elapsed() >= timeout {
                return Ok(None);
            }
            thread::sleep(Duration::from_millis(100));
        }
    }

    fn capture(command: Command, limit: usize) -> Result<Captured, String> {
        capture_until(command, limit, None)
    }

    fn capture_until(
        mut command: Command,
        limit: usize,
        timeout: Option<Duration>,
    ) -> Result<Captured, String> {
        if timeout.is_some() {
            command.process_group(0);
        }
        let mut child = command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(friendly)?;
        let stdout = child.stdout.take().expect("stdout is piped");
        let stderr = child.stderr.take().expect("stderr is piped");
        thread::scope(|scope| {
            let stdout = scope.spawn(move || read_capped(stdout, limit));
            let stderr = scope.spawn(move || read_capped(stderr, LOG_LIMIT));
            let (status, timed_out) = match timeout {
                Some(timeout) => match wait_for_child(&mut child, timeout).map_err(friendly)? {
                    Some(status) => (status, false),
                    None => {
                        // Only the read-only preview has a deadline. Stop its descendants too
                        // so a process holding a pipe open cannot leave the preview locked.
                        let group = -(child.id() as libc::pid_t);
                        unsafe { libc::kill(group, libc::SIGTERM) };
                        let stopped =
                            wait_for_child(&mut child, Duration::from_secs(2)).map_err(friendly)?;
                        unsafe { libc::kill(group, libc::SIGKILL) };
                        (
                            stopped
                                .map(Ok)
                                .unwrap_or_else(|| child.wait())
                                .map_err(friendly)?,
                            true,
                        )
                    }
                },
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
            if timed_out {
                return Err(format!("Mole 扫描超时。\n{}", captured.log()));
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

    fn confirm(
        window: &WebviewWindow,
        title: &str,
        description: &str,
        button: &str,
    ) -> Result<bool, String> {
        let app = window.app_handle();
        let dialogs = app.state::<files::FileSaveState>();
        let slot = files::window_slot(window.label()).ok_or("主窗口不可用。")?;
        let _dialog = dialogs.begin(slot)?;
        Ok(app
            .dialog()
            .message(description)
            .title(title)
            .parent(window)
            .buttons(MessageDialogButtons::OkCancelCustom(
                button.into(),
                "取消".into(),
            ))
            .blocking_show())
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
        let mut command = Command::new(path);
        configure(&mut command);
        // Finder-launched apps do not inherit Bun's standard per-user bin directory.
        // Mole can use Bun's own cache handling when the installed tool is visible.
        if let Some(bun_dir) = env::var_os("HOME")
            .map(|home| PathBuf::from(home).join(".bun/bin"))
            .filter(|directory| directory.is_absolute() && accessible_file(&directory.join("bun")))
        {
            if let Ok(path) = env::join_paths(env::split_paths(PATH).chain([bun_dir])) {
                command.env("PATH", path);
            }
        }
        command.env_remove("MOLE_DRY_RUN").args(args);
        capture_until(command, LOG_LIMIT, timeout)
    }

    fn mole_version(path: &Path) -> Option<String> {
        let output = mole_command(path, &["--version"], None).ok()?;
        if !output.success() {
            return None;
        }
        clean_terminal_output(&output.stdout)
            .lines()
            .filter_map(|line| line.trim().strip_prefix("Mole version "))
            .find(|version| version.as_bytes().first().is_some_and(u8::is_ascii_digit))
            .map(str::to_owned)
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

    pub(super) fn mole(window: &WebviewWindow, request: MoleRequest) -> Result<Value, String> {
        let app = window.app_handle();
        check_tool_capability(app, MOLE_ID, ToolCapability::MoleManage)?;
        let mut preview = MOLE_PREVIEW
            .try_lock()
            .map_err(|_| "已有 Mole 操作正在进行。")?;
        match request {
            MoleRequest::Status => match mole_installation() {
                Some((path, version)) => {
                    Ok(json!({ "installed": true, "version": version, "path": path }))
                }
                None => Ok(json!({ "installed": false })),
            },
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
                installer(MOLE_INSTALLER)?;
                Ok(json!({ "started": true }))
            }
            MoleRequest::Preview => {
                *preview = None;
                let (path, _) = mole_installation().ok_or("请先安装 Mole。")?;
                let started = SystemTime::now();
                let output = mole_command(&path, &["clean", "--dry-run"], Some(MOLE_SCAN_TIMEOUT))?
                    .require_success("扫描 Mole 清理项目")?
                    .log();
                let details = mole_details(&output, started);
                let token = Uuid::new_v4().to_string();
                *preview = Some(Preview {
                    token: token.clone(),
                    executable: path,
                    created: Instant::now(),
                });
                let mut result = json!({ "token": token, "output": output });
                if let Some(details) = details {
                    result["details"] = json!(details);
                }
                Ok(result)
            }
            MoleRequest::Clean { token } => {
                let valid = preview
                    .as_ref()
                    .filter(|preview| {
                        preview.token == token && preview.created.elapsed() < PREVIEW_TTL
                    })
                    .filter(|preview| mole_version(&preview.executable).is_some())
                    .ok_or("清理预览已失效，请重新扫描。")?;
                if !confirm(
                    window,
                    "确认运行 Mole 清理？",
                    "Mole 会重新检查当前可清理的项目后执行。磁盘内容变化时，结果可能与预览不同。",
                    "确认清理",
                )? {
                    return Ok(json!({ "cancelled": true }));
                }
                check_tool_capability(app, MOLE_ID, ToolCapability::MoleManage)?;
                if valid.created.elapsed() >= PREVIEW_TTL {
                    return Err("清理预览已失效，请重新扫描。".into());
                }
                let path = preview.take().expect("valid preview").executable;
                Ok(mole_command(&path, &["clean"], None)?.result())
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
    ) -> Result<Value, String> {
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
                    let version = capture(
                        brew_command(installation, apple_silicon, &["--version"], true),
                        LOG_LIMIT,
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
                installer(BREW_INSTALLER)?;
                Ok(json!({ "started": true }))
            }
            HomebrewRequest::Inventory { installation_id } => {
                if !installation_id.available() {
                    return Err("找不到所选的 Homebrew，请刷新安装状态。".into());
                }
                let installed = capture(
                    brew_command(
                        installation_id,
                        apple_silicon,
                        &["info", "--json=v2", "--installed"],
                        true,
                    ),
                    INVENTORY_LIMIT,
                )?
                .require_success("读取已安装软件包")?
                .stdout;
                let outdated = capture(
                    brew_command(
                        installation_id,
                        apple_silicon,
                        &["outdated", "--json=v2"],
                        true,
                    ),
                    INVENTORY_LIMIT,
                )
                .and_then(|output| output.require_success("读取可更新软件包"));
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
