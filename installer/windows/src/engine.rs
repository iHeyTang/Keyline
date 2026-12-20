//! The guide never extracts or removes application files. The original Tauri
//! installer owns installation and registration, including the uninstaller.
use serde_json::{json, Value};
use std::{
    fs::{self, File, Metadata},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};

#[cfg(windows)]
pub use native::install;

const MAIN: &str = "keyline.exe";
const NODE: &str = "keyline-node.exe";
const UNINSTALL: &str = "uninstall.exe";
const RUNTIME: &str = "raycast-runtime";
const SCRIPTS: [&str; 3] = [
    "agent-runner.mjs",
    "runtime-broker.mjs",
    "mcp-stdio-bridge.mjs",
];
// NSIS still uses MAX_PATH for extraction. Our longest bundled relative
// resource currently needs 124 UTF-16 units, excluding separator and NUL.
const MAX_DIR_UNITS: usize = 128;

fn reserved_device(component: &str) -> bool {
    let stem = component
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
    ) || stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|n| {
            matches!(
                n,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
}

// Inspect the original spelling, before Windows or Path::components can
// normalize away dot segments, repeated separators, or trailing dots.
fn validate_dir(dir: &Path) -> Result<&str, String> {
    let path = dir.to_str().ok_or("安装目录包含无法识别的字符。")?;
    if path.encode_utf16().count() > MAX_DIR_UNITS {
        return Err(format!(
            "安装目录过长，请选择较短的路径（最多 {MAX_DIR_UNITS} 个 UTF-16 单元）。"
        ));
    }
    let bytes = path.as_bytes();
    if bytes.len() < 4 || !bytes[0].is_ascii_alphabetic() || &bytes[1..3] != b":\\" {
        return Err("请选择本地磁盘上的绝对路径，例如 D:\\Apps\\Keyline。".into());
    }
    if !path
        .rsplit('\\')
        .next()
        .is_some_and(|name| name.eq_ignore_ascii_case("Keyline"))
    {
        return Err("请选择名为 Keyline 的专用安装目录。".into());
    }
    for component in path[3..].split('\\') {
        if component.is_empty()
            || component.ends_with(['.', ' '])
            || component
                .chars()
                .any(|c| c.is_control() || r#"/:*?"<>|"#.contains(c))
            || reserved_device(component)
        {
            return Err("安装目录包含无效名称或特殊字符，请更换目录。".into());
        }
    }
    Ok(path)
}

fn nsis_args(dir: &Path, shortcut: bool) -> Result<String, String> {
    let path = validate_dir(dir)?;
    // NSIS consumes the whole unquoted tail after /D=, including spaces.
    // No command interpreter is involved. Never append arguments after /D.
    let flag = if shortcut { "" } else { " /NS" };
    Ok(format!("/S{flag} /D={path}"))
}

fn is_link(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}

// Permit a redirected parent profile, but never follow a junction at the
// installation leaf. The resolved parent must also be a local disk.
fn existing_ancestor(dir: &Path) -> Result<&Path, String> {
    for path in dir.ancestors() {
        let meta = match fs::symlink_metadata(path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("无法检查安装目录：{e}")),
        };
        if path == dir {
            if !meta.is_dir() || is_link(&meta) {
                return Err("安装目录不能是文件、符号链接或目录联接。".into());
            }
            let mut entries = fs::read_dir(dir).map_err(|e| format!("无法读取安装目录：{e}"))?;
            if entries.next().is_some() {
                return Err(
                    "安装目录不是空目录。请选择空的 Keyline 目录，以免覆盖已有文件。".into(),
                );
            }
        } else if !path.is_dir() {
            return Err("安装路径中的上级目录不可用。".into());
        }
        return Ok(path);
    }
    Err("找不到安装磁盘，请重新选择目录。".into())
}

fn check_executable(mut file: &File) -> io::Result<()> {
    let mut header = [0u8; 64];
    file.read_exact(&mut header)?;
    let offset = u32::from_le_bytes(header[60..].try_into().unwrap());
    if &header[..2] != b"MZ" || offset < 64 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "无效的 Windows 程序",
        ));
    }
    file.seek(SeekFrom::Start(offset.into()))?;
    let mut signature = [0u8; 4];
    file.read_exact(&mut signature)?;
    if &signature != b"PE\0\0" {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "程序文件损坏"));
    }
    Ok(())
}

fn file_size(path: &Path) -> u64 {
    fs::symlink_metadata(path)
        .ok()
        .filter(|meta| meta.is_file() && !is_link(meta))
        .map_or(0, |meta| meta.len())
}

// These are milestones, not a timer. NSIS writes the main executable,
// resources, external binaries, and uninstaller in that order.
fn observed_progress(dir: &Path) -> u8 {
    if file_size(&dir.join(UNINSTALL)) > 0 {
        return 94;
    }
    let node = file_size(&dir.join(NODE));
    if node > 0 {
        return 65 + (node / (4 * 1024 * 1024)).min(24) as u8;
    }
    if file_size(&dir.join(RUNTIME).join(SCRIPTS[0])) > 0 {
        return 56;
    }
    let main = file_size(&dir.join(MAIN));
    if main > 0 {
        return 24 + (main / (2 * 1024 * 1024)).min(26) as u8;
    }
    18
}

fn verify_install(dir: &Path) -> Result<PathBuf, String> {
    for path in [dir.to_owned(), dir.join(RUNTIME)] {
        if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir() && !is_link(&m)) {
            return Err(format!("安装目录缺失或被重定向：{}", path.display()));
        }
    }
    for name in [MAIN, NODE, UNINSTALL] {
        let path = dir.join(name);
        if file_size(&path) == 0 {
            return Err(format!("安装不完整，缺少 {name}。"));
        }
        File::open(path)
            .and_then(|f| check_executable(&f))
            .map_err(|e| format!("无法验证 {name}：{e}"))?;
    }
    for name in SCRIPTS {
        if file_size(&dir.join(RUNTIME).join(name)) == 0 {
            return Err(format!("安装不完整，缺少运行时文件 {name}。"));
        }
    }
    Ok(dir.join(MAIN))
}

#[cfg(windows)]
mod native {
    use super::*;
    use std::{
        ffi::OsString,
        os::windows::{
            ffi::{OsStrExt, OsStringExt},
            fs::OpenOptionsExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
            process::CommandExt,
        },
        path::{Component, Prefix},
        process, ptr,
    };
    use windows_sys::Win32::{
        Foundation::INVALID_HANDLE_VALUE,
        Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW, FILE_SHARE_READ},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
                TH32CS_SNAPPROCESS,
            },
            Threading::{
                OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
            },
            WindowsProgramming::DRIVE_FIXED,
        },
    };

    fn parent_image() -> io::Result<PathBuf> {
        // SAFETY: the two successful Win32 calls transfer owned handles to us.
        // The entry and path buffers remain live for each synchronous call.
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return Err(io::Error::last_os_error());
            }
            let snapshot = OwnedHandle::from_raw_handle(snapshot);
            let mut entry = PROCESSENTRY32W {
                dwSize: size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut ok = Process32FirstW(snapshot.as_raw_handle(), &mut entry);
            while ok != 0 && entry.th32ProcessID != process::id() {
                ok = Process32NextW(snapshot.as_raw_handle(), &mut entry);
            }
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            let parent = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION,
                0,
                entry.th32ParentProcessID,
            );
            if parent.is_null() {
                return Err(io::Error::last_os_error());
            }
            let parent = OwnedHandle::from_raw_handle(parent);
            let mut path = vec![0u16; 32768];
            let mut len = path.len() as u32;
            if QueryFullProcessImageNameW(parent.as_raw_handle(), 0, path.as_mut_ptr(), &mut len)
                == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(OsString::from_wide(&path[..len as usize]).into())
        }
    }

    fn open_setup(setup: &Path) -> Result<File, String> {
        if !setup.is_absolute()
            || !setup
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("exe"))
            || setup.as_os_str().encode_wide().count() >= 260
        {
            return Err("安装包路径无效或过长，请将安装包移至较短的路径后重新打开。".into());
        }
        // Keep the original image open without write/delete sharing through
        // CreateProcess. Never trust an executable path supplied by the UI.
        let file = File::options()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(setup)
            .map_err(|e| format!("无法读取安装包：{e}"))?;
        let parent = parent_image()
            .and_then(fs::canonicalize)
            .map_err(|e| format!("无法核实安装包来源，请重新打开原安装包：{e}"))?;
        if fs::canonicalize(setup).as_ref().ok() != Some(&parent) {
            return Err("安装包与启动引导程序的文件不一致，请重新打开原安装包。".into());
        }
        check_executable(&file).map_err(|e| format!("安装包文件无效：{e}"))?;
        Ok(file)
    }

    fn fixed_drive(path: &Path) -> bool {
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return false;
        };
        let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else {
            return false;
        };
        let root = [letter as u16, b':' as u16, b'\\' as u16, 0];
        // SAFETY: root is a NUL-terminated UTF-16 drive root.
        unsafe { GetDriveTypeW(root.as_ptr()) == DRIVE_FIXED }
    }

    fn resolve_destination(dir: &Path) -> Result<(&Path, PathBuf), String> {
        if !fixed_drive(dir) {
            return Err("请选择本机固定磁盘上的目录。".into());
        }
        let parent = existing_ancestor(dir)?;
        let resolved = fs::canonicalize(parent).map_err(|e| format!("无法解析目标路径：{e}"))?;
        if !fixed_drive(&resolved) {
            return Err("安装目录不能重定向到网络或移动磁盘。".into());
        }

        let destination = if dir == parent {
            resolved
        } else {
            resolved.join(dir.strip_prefix(parent).unwrap())
        };
        let physical = destination.to_str().ok_or("安装路径包含无法识别的字符。")?;
        // A junction may hide an overly long or protected system path.
        let physical = physical.strip_prefix(r"\\?\").unwrap_or(physical);
        validate_dir(Path::new(physical))?;
        if let Some(folder) = physical[3..].split('\\').next() {
            if ["Windows", "System Volume Information", "$Recycle.Bin"]
                .iter()
                .any(|name| folder.eq_ignore_ascii_case(name))
            {
                return Err("请勿安装到系统目录。".into());
            }
        }
        Ok((parent, destination))
    }

    fn prepare_destination(dir: &Path) -> Result<PathBuf, String> {
        let (parent, destination) = resolve_destination(dir)?;
        let path: Vec<_> = parent.as_os_str().encode_wide().chain([0]).collect();
        let mut free = 0;
        // SAFETY: path is NUL-terminated and free points to a u64 output.
        if unsafe {
            GetDiskFreeSpaceExW(path.as_ptr(), &mut free, ptr::null_mut(), ptr::null_mut())
        } == 0
        {
            return Err(format!(
                "无法确认安装磁盘空间：{}",
                io::Error::last_os_error()
            ));
        }
        if free < 200 * 1024 * 1024 {
            return Err("安装磁盘可用空间不足，请至少预留 200 MiB。".into());
        }
        // Only touch a uniquely named probe, never delete the target on error.
        if parent == dir {
            tempfile::tempfile_in(parent).map_err(|e| format!("无法写入安装目录：{e}"))?;
        } else {
            tempfile::tempdir_in(parent)
                .and_then(|probe| probe.close())
                .map_err(|e| format!("无法在所选位置创建目录：{e}"))?;
        }
        Ok(destination)
    }

    pub fn install(
        setup: &Path,
        dir: &Path,
        shortcut: bool,
        cancelled: &AtomicBool,
        mut emit: impl FnMut(Value),
    ) -> Result<Option<PathBuf>, String> {
        if cancelled.load(Ordering::Acquire) {
            return Ok(None);
        }
        let args = nsis_args(dir, shortcut)?;
        let _image = open_setup(setup)?;
        emit(json!({"type":"progress", "value": 6}));
        if cancelled.load(Ordering::Acquire) {
            return Ok(None);
        }
        let expected = prepare_destination(dir)?;
        emit(json!({"type":"progress", "value": 12}));
        if resolve_destination(dir)?.1 != expected {
            return Err("安装路径在检查过程中发生变化，请重新选择。".into());
        }
        let mut command = Command::new(setup);
        command.raw_arg(args);
        commit(command, dir, &expected, cancelled, emit)
    }

    #[test]
    fn checks_actual_windows_parent_and_probes_without_leaving_files() {
        let parent = parent_image().unwrap();
        open_setup(&parent).unwrap();
        let temp = tempfile::tempdir().unwrap();
        let other = temp.path().join("other.exe");
        fs::write(&other, b"not the parent").unwrap();
        assert!(open_setup(&other).unwrap_err().contains("不一致"));

        let dir = temp.path().join("我的 应用").join("Keyline");
        let expected = prepare_destination(&dir).unwrap();
        assert!(!dir.exists());
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(prepare_destination(&dir).unwrap(), expected);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        fs::write(dir.join("existing.txt"), b"keep").unwrap();
        assert!(prepare_destination(&dir).is_err());
    }
}

fn commit(
    mut command: Command,
    dir: &Path,
    expected: &Path,
    cancelled: &AtomicBool,
    mut emit: impl FnMut(Value),
) -> Result<Option<PathBuf>, String> {
    if cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }

    // From this point NSIS owns disk and registry mutations. A forced
    // cancellation could leave a registered but incomplete installation.
    emit(json!({"type":"locked"}));
    let mut child = command
        .env("KEYLINE_GUIDED_INSTALL", "1")
        .spawn()
        .map_err(|e| format!("无法启动安装程序：{e}"))?;
    let mut progress = 0;
    let status = loop {
        if let Some(status) = child
            .try_wait()
            .or_else(|_| child.wait().map(Some))
            .map_err(|e| format!("无法确认安装状态，请勿重复安装：{e}"))?
        {
            break status;
        }
        let next = observed_progress(dir);
        if next > progress {
            progress = next;
            emit(json!({"type":"progress", "value": progress}));
        }
        thread::sleep(Duration::from_millis(120));
    };
    if !status.success() {
        return Err(format!(
            "安装程序异常退出（{status}）。请检查安装目录和系统权限。"
        ));
    }
    emit(json!({"type":"progress", "value": 97}));
    if fs::canonicalize(dir).ok().as_deref() != Some(expected) {
        return Err("未能在所选位置确认安装目录，请检查安装结果。".into());
    }
    let executable = verify_install(dir)?;
    emit(json!({"type":"progress", "value": 100}));
    Ok(Some(executable))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Stdio;

    #[test]
    fn nsis_tail_is_literal_even_with_spaces_unicode_and_shell_metacharacters() {
        let dir = Path::new(r"D:\我的 应用 (beta) & demo\Keyline");
        assert_eq!(
            nsis_args(dir, true).unwrap(),
            r"/S /D=D:\我的 应用 (beta) & demo\Keyline"
        );
        assert_eq!(
            nsis_args(dir, false).unwrap(),
            r"/S /NS /D=D:\我的 应用 (beta) & demo\Keyline"
        );
        assert!(validate_dir(Path::new(r"c:\KEYLINE")).is_ok());
    }

    #[test]
    fn refuses_ambiguous_unsafe_or_truncatable_paths_before_calling_nsis() {
        for dir in [
            "",
            "Keyline",
            r"C:\",
            r"C:Keyline",
            r"D:\Apps",
            r"C:\Keyline\",
            r"\\host\share\Keyline",
            r"\\?\C:\Keyline",
            r"\\.\D:\Keyline",
            r"C:\.\Keyline",
            r"C:\..\Keyline",
            r"C:\x\\Keyline",
            r"C:\name.\Keyline",
            r"C:\name \Keyline",
            r"C:\CON.txt\Keyline",
            r"C:\NUL\Keyline",
            r"C:\lpt¹.log\Keyline",
            r"C:\cOm1\Keyline",
            r"C:\foo:stream\Keyline",
            r#"C:\Apps" /R "\Keyline"#,
            r"C:\x /UPDATE\Keyline",
            "C:\\foo\0bar\\Keyline",
            "C:\\foo\r\nbar\\Keyline",
        ] {
            assert!(nsis_args(Path::new(dir), true).is_err(), "{dir:?}");
        }
        // Count UTF-16 units, not Unicode scalar values or UTF-8 bytes.
        let prefix = "🚀".repeat((MAX_DIR_UNITS - 11) / 2);
        let at_limit = format!(r"C:\{prefix}张\Keyline");
        assert_eq!(at_limit.encode_utf16().count(), MAX_DIR_UNITS);
        assert!(validate_dir(Path::new(&at_limit)).is_ok());
        assert!(validate_dir(Path::new(&format!(r"C:\{prefix}张三\Keyline"))).is_err());
    }

    #[test]
    fn only_empty_or_absent_application_directories_are_accepted() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("中文 空格").join("Keyline");
        assert_eq!(existing_ancestor(&dir).unwrap(), temp.path());
        assert!(!dir.exists());
        fs::create_dir_all(&dir).unwrap();
        assert_eq!(existing_ancestor(&dir).unwrap(), dir);
        let keep = dir.join(".keep");
        fs::write(&keep, b"user").unwrap();
        assert!(existing_ancestor(&dir).is_err());
        assert!(existing_ancestor(&keep).is_err());
        assert_eq!(fs::read(&keep).unwrap(), b"user");
        #[cfg(unix)]
        {
            let link = temp.path().join("Keyline");
            let empty = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(empty.path(), &link).unwrap();
            assert!(existing_ancestor(&link).is_err());
        }
    }

    fn payload(dir: &Path) {
        let mut image = [0u8; 68];
        image[..2].copy_from_slice(b"MZ");
        image[60] = 64;
        image[64..].copy_from_slice(b"PE\0\0");
        for name in [MAIN, NODE, UNINSTALL] {
            fs::write(dir.join(name), image).unwrap();
        }
        fs::create_dir_all(dir.join(RUNTIME)).unwrap();
        for name in SCRIPTS {
            fs::write(dir.join(RUNTIME).join(name), "export {};").unwrap();
        }
    }

    #[test]
    fn progress_requires_file_writes_and_success_requires_all_entrypoints() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        assert_eq!(observed_progress(dir), 18);
        fs::write(dir.join(MAIN), "main").unwrap();
        assert_eq!(observed_progress(dir), 24);
        fs::create_dir(dir.join(RUNTIME)).unwrap();
        fs::write(dir.join(RUNTIME).join(SCRIPTS[0]), "script").unwrap();
        assert_eq!(observed_progress(dir), 56);
        fs::write(dir.join(NODE), "node").unwrap();
        assert_eq!(observed_progress(dir), 65);
        payload(dir);
        assert_eq!(observed_progress(dir), 94);
        assert_eq!(verify_install(dir).unwrap(), dir.join(MAIN));
        fs::write(dir.join(RUNTIME).join(SCRIPTS[2]), "").unwrap();
        assert!(verify_install(dir).unwrap_err().contains(SCRIPTS[2]));
        fs::write(dir.join(MAIN), "damaged").unwrap();
        assert!(verify_install(dir).unwrap_err().contains(MAIN));
    }

    // Use this test binary as a harmless child, never a real installer.
    fn child(success: bool) -> Command {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.arg(if success { "--list" } else { "--bad-argument" })
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd
    }

    #[test]
    fn cancellation_before_commit_spawns_nothing_and_locked_commit_runs_to_completion() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let expected = dir.canonicalize().unwrap();
        let cancelled = AtomicBool::new(true);
        let result = commit(
            Command::new("must-not-spawn"),
            dir,
            &expected,
            &cancelled,
            |_| panic!(),
        );
        assert_eq!(result.unwrap(), None);
        assert_eq!(fs::read_dir(dir).unwrap().count(), 0);

        payload(dir);
        cancelled.store(false, Ordering::Release);
        let mut events = vec![];
        let result = commit(child(true), dir, &expected, &cancelled, |event| {
            if event["type"] == "locked" {
                cancelled.store(true, Ordering::Release);
            }
            events.push(event);
        });
        assert_eq!(result.unwrap(), Some(dir.join(MAIN)));
        assert_eq!(events[0]["type"], "locked");
        assert_eq!(events.last().unwrap()["value"], 100);
    }

    #[test]
    fn partial_or_failed_installs_never_report_success_or_delete_files() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let expected = dir.canonicalize().unwrap();
        let cancelled = AtomicBool::new(false);
        let no_success = |event: Value| assert_ne!(event["value"], 100);
        assert!(commit(child(true), dir, &expected, &cancelled, no_success).is_err());
        payload(dir);
        let err = commit(child(false), dir, &expected, &cancelled, no_success).unwrap_err();
        assert!(err.contains("异常退出"));
        assert!(dir.join(MAIN).exists());
    }
}
