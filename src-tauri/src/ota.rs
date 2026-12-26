use std::{
    borrow::Cow,
    cmp::Ordering,
    collections::HashMap,
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    sync::{Arc, RwLock},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use flate2::read::GzDecoder;
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tar::{Archive, EntryType};
use tauri::{
    utils::assets::{AssetKey, AssetsIter, CspHash},
    App, AppHandle, Assets, Emitter, Manager, Runtime, WebviewWindow,
};
use uuid::Uuid;

pub(crate) const HOST_API_VERSION: u32 = 1;

pub(crate) const HOST_CAPABILITIES: &[&str] = &[
    "hot_ui.v1",
    "hot_runtime.v1",
    "daemon_acl.v1",
    "generic_event_route.v1",
    "send_extra_passthrough.v1",
    "win_detached_daemon.v1",
];

const OTA_STATE_FILENAME: &str = "state.json";
const MAX_UI_ARCHIVE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_RUNTIME_ARCHIVE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_EXTRACTED_TOTAL_BYTES: u64 = 128 * 1024 * 1024;
const MAX_EXTRACTED_FILES: usize = 2048;
const MAX_TRIAL_BOOT_ATTEMPTS: u32 = 2;
const UI_WATCHDOG_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_RETAINED_BUNDLES_PER_KIND: usize = 3;

const REQUIRED_UI_FILES: &[&str] = &["index.html", "remote.html"];
const REQUIRED_RUNTIME_FILES: &[&str] = &[
    "agent-runner.mjs",
    "mcp-stdio-bridge.mjs",
    "runtime-broker.mjs",
];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostRuntimeInfo {
    pub host_version: String,
    pub host_api_version: u32,
    pub host_capabilities: Vec<String>,
    pub embedded_version: String,
    pub active_ui_version: String,
    pub active_ui_source: String,
    pub active_ui_trial: bool,
    pub pending_ui_version: Option<String>,
    pub active_runtime_version: String,
    pub active_runtime_source: String,
    pub active_runtime_trial: bool,
    pub pending_runtime_version: Option<String>,
    pub channel: String,
    pub ota_enabled: bool,
    pub platform: String,
    pub arch: String,
    pub bundle_id: String,
    pub last_applied_sequence: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActiveBundleRecord {
    pub version: String,
    pub release_id: String,
    pub commit_sha: String,
    pub sequence: u64,
    pub embedded_baseline_version: String,
    pub bundle_dir: String,
    #[serde(default)]
    pub runtime_hash: Option<String>,
    #[serde(default)]
    pub schema_version: Option<u32>,
    #[serde(default)]
    pub pre_ota_db_backup: Option<String>,
    #[serde(default)]
    pub trial: bool,
    #[serde(default)]
    pub boot_attempts: u32,
    #[serde(default)]
    pub healthy: bool,
    #[serde(default)]
    pub activated_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StagedBundleRecord {
    pub version: String,
    pub release_id: String,
    pub commit_sha: String,
    pub sequence: u64,
    pub bundle_dir: String,
    #[serde(default)]
    pub runtime_hash: Option<String>,
    #[serde(default)]
    pub schema_version: Option<u32>,
    #[serde(default)]
    pub pre_ota_db_backup: Option<String>,
    #[serde(default)]
    pub staged_at: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OtaPersistedState {
    #[serde(default)]
    pub last_applied_sequence: u64,
    #[serde(default = "default_channel")]
    pub channel: String,
    #[serde(default)]
    pub active_ui: Option<ActiveBundleRecord>,
    #[serde(default)]
    pub previous_ui: Option<ActiveBundleRecord>,
    #[serde(default)]
    pub active_runtime: Option<ActiveBundleRecord>,
    #[serde(default)]
    pub previous_runtime: Option<ActiveBundleRecord>,
    #[serde(default)]
    pub pending_ui: Option<StagedBundleRecord>,
    #[serde(default)]
    pub pending_runtime: Option<StagedBundleRecord>,
    #[serde(default)]
    pub blocked_ui_versions: Vec<String>,
    #[serde(default)]
    pub blocked_runtime_versions: Vec<String>,
}

fn default_channel() -> String {
    "stable".to_owned()
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OtaBundleDescriptor {
    pub version: String,
    pub sha256: String,
    pub size: u64,
    #[serde(default)]
    pub runtime_hash: Option<String>,
    #[serde(default)]
    pub schema_version: Option<u32>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OtaManifestPayload {
    pub manifest_version: u32,
    pub sequence: u64,
    pub channel: String,
    pub release_id: String,
    pub commit_sha: String,
    pub min_host_api_version: u32,
    #[serde(default)]
    pub required_host_capabilities: Vec<String>,
    #[serde(default)]
    pub ui: Option<OtaBundleDescriptor>,
    #[serde(default)]
    pub runtime: Option<OtaBundleDescriptor>,
}

#[derive(Clone, Debug)]
struct LoadedUiBundle {
    #[allow(dead_code)]
    root_dir: PathBuf,
    allowed_files: HashMap<String, PathBuf>,
}

#[derive(Clone)]
pub(crate) struct HotUiAssetState {
    ota_root: Arc<RwLock<PathBuf>>,
    bundle_id: String,
    embedded_version: String,
    active_ui: Arc<RwLock<Option<LoadedUiBundle>>>,
    state: Arc<RwLock<OtaPersistedState>>,
}

pub(crate) struct EmptyAssets;

impl<R: Runtime> Assets<R> for EmptyAssets {
    fn get(&self, _key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        None
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }

    fn csp_hashes(&self, _html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

pub(crate) struct HotSwapAssets<R: Runtime> {
    embedded: Box<dyn Assets<R>>,
    hot_state: HotUiAssetState,
}

impl<R: Runtime> HotSwapAssets<R> {
    pub(crate) fn new(embedded: Box<dyn Assets<R>>, hot_state: HotUiAssetState) -> Self {
        Self {
            embedded,
            hot_state,
        }
    }
}

impl<R: Runtime> Assets<R> for HotSwapAssets<R> {
    fn setup(&self, app: &App<R>) {
        self.embedded.setup(app);
        if let Ok(app_data) = app.path().app_data_dir() {
            self.hot_state.reconcile_data_dir(app_data);
        }
    }

    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        let guard = self.hot_state.active_ui.read().ok()?;
        if let Some(bundle) = guard.as_ref() {
            let normalized = normalize_asset_key(key.as_ref())?;
            let path = bundle.allowed_files.get(&normalized)?;
            let bytes = fs::read(path).ok()?;
            return Some(Cow::Owned(bytes));
        }
        drop(guard);
        self.embedded.get(key)
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        self.embedded.iter()
    }

    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        if let Ok(guard) = self.hot_state.active_ui.read() {
            if guard.is_some() {
                // Verified Keyline HTML documents contain no inline scripts or styles.
                return Box::new(std::iter::empty());
            }
        }
        self.embedded.csp_hashes(html_path)
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(dir)
        .map_err(|e| format!("无法创建目录 {}: {e}", dir.display()))
}

fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        ensure_private_dir(parent)?;
    }
    let tmp = path.with_extension(format!("tmp-{}", Uuid::new_v4().simple()));
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| format!("序列化 OTA 状态失败: {e}"))?;
    fs::write(&tmp, &bytes).map_err(|e| format!("写入临时状态失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("提交 OTA 状态失败: {err}"));
    }
    Ok(())
}

pub(crate) fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let clean = raw.trim().trim_start_matches('v').trim_start_matches('V');
    let core = clean.split('-').next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub(crate) fn compare_semver(a: &str, b: &str) -> Ordering {
    match (parse_semver(a), parse_semver(b)) {
        (Some(pa), Some(pb)) => pa.cmp(&pb),
        _ => a.cmp(b),
    }
}

fn is_ota_enabled_for_bundle(bundle_id: &str) -> bool {
    if !crate::coexistence::is_dev_identifier(bundle_id) {
        return true;
    }
    std::env::var("KEYLINE_DEV_ENABLE_OTA").ok().as_deref() == Some("1")
}

fn pre_run_app_data_dir(identifier: &str) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME").map(PathBuf::from)?;
        if !home.is_absolute() {
            return None;
        }
        Some(home.join("Library/Application Support").join(identifier))
    }
    #[cfg(target_os = "windows")]
    {
        let appdata = std::env::var_os("APPDATA").map(PathBuf::from)?;
        if !appdata.is_absolute() {
            return None;
        }
        Some(appdata.join(identifier))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let home = std::env::var_os("HOME").map(PathBuf::from)?;
        Some(home.join(".local/share").join(identifier))
    }
}

fn normalize_asset_key(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_start_matches('/');
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    let mut parts = Vec::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." || segment.contains('\\') || segment.contains(':') {
            return None;
        }
        parts.push(segment);
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

fn sanitize_bundle_subdir(name: &str) -> Result<&str, String> {
    let valid = !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        && !name.contains("..");
    if !valid {
        return Err("无效的热更包目录标识。".into());
    }
    Ok(name)
}

fn load_ui_bundle_from_dir(root_dir: &Path, _version: &str) -> Result<LoadedUiBundle, String> {
    if !root_dir.is_dir() || !root_dir.join(".ready").is_file() {
        return Err("热更 UI 包未就绪或已缺失。".into());
    }
    let mut allowed_files = HashMap::new();
    collect_bundle_files(root_dir, root_dir, &mut allowed_files)?;
    for required in REQUIRED_UI_FILES {
        if !allowed_files.contains_key(*required) {
            return Err(format!("热更 UI 包缺少必需入口文件: {required}"));
        }
    }
    Ok(LoadedUiBundle {
        root_dir: root_dir.to_path_buf(),
        allowed_files,
    })
}

fn collect_bundle_files(
    root: &Path,
    current: &Path,
    out: &mut HashMap<String, PathBuf>,
) -> Result<(), String> {
    let entries = fs::read_dir(current).map_err(|e| format!("读取热更目录失败: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("遍历热更目录失败: {e}"))?;
        let meta = entry
            .file_type()
            .map_err(|e| format!("读取文件类型失败: {e}"))?;
        if meta.is_symlink() {
            return Err("热更包目录包含非法符号链接。".into());
        }
        let path = entry.path();
        if meta.is_dir() {
            collect_bundle_files(root, &path, out)?;
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|_| "热更文件路径越界。".to_owned())?;
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if rel_str == ".ready" {
                continue;
            }
            let Some(norm) = normalize_asset_key(&rel_str) else {
                return Err(format!("热更文件相对路径非法: {rel_str}"));
            };
            if out.len() >= MAX_EXTRACTED_FILES {
                return Err("热更包文件数量超出安全上限。".into());
            }
            out.insert(norm, path);
        }
    }
    Ok(())
}

fn decode_hex_32(hex: &str) -> Option<[u8; 32]> {
    let clean = hex.trim();
    if clean.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (idx, chunk) in clean.as_bytes().chunks_exact(2).enumerate() {
        let pair = std::str::from_utf8(chunk).ok()?;
        out[idx] = u8::from_str_radix(pair, 16).ok()?;
    }
    Some(out)
}

fn runtime_keyring(bundle_id: &str) -> Vec<(String, [u8; 32])> {
    let mut keys = Vec::new();
    if let Some(compiled) = option_env!("KEYLINE_OTA_PUBLIC_KEY_HEX") {
        if let Some(bytes) = decode_hex_32(compiled) {
            let key_id = option_env!("KEYLINE_OTA_PUBLIC_KEY_ID")
                .unwrap_or("official-v1")
                .to_owned();
            keys.push((key_id, bytes));
        }
    }
    if let Some(compiled_next) = option_env!("KEYLINE_OTA_PUBLIC_KEY_NEXT_HEX") {
        if let Some(bytes) = decode_hex_32(compiled_next) {
            let key_id = option_env!("KEYLINE_OTA_PUBLIC_KEY_NEXT_ID")
                .unwrap_or("official-v2")
                .to_owned();
            keys.push((key_id, bytes));
        }
    }
    // Never accept runtime key overrides on the production release bundle identifier.
    if crate::coexistence::is_dev_identifier(bundle_id) {
        if let Ok(dev_hex) = std::env::var("KEYLINE_OTA_DEV_PUBLIC_KEY_HEX") {
            if let Some(bytes) = decode_hex_32(&dev_hex) {
                let key_id = std::env::var("KEYLINE_OTA_DEV_PUBLIC_KEY_ID")
                    .unwrap_or_else(|_| "dev-v1".to_owned());
                keys.push((key_id, bytes));
            }
        }
    }
    keys
}

pub(crate) fn verify_manifest_signature(
    manifest_raw: &[u8],
    signature_b64: &str,
    key_id: Option<&str>,
    keyring: &[(String, [u8; 32])],
) -> Result<(), String> {
    if keyring.is_empty() {
        return Err("当前客户端未配置可信 OTA 公钥，已拒绝热更新。".into());
    }
    let sig_bytes = STANDARD
        .decode(signature_b64.trim())
        .map_err(|_| "OTA 签名编码格式无效。".to_owned())?;
    if sig_bytes.len() != 64 {
        return Err("OTA Ed25519 签名长度无效。".into());
    }
    let candidates: Vec<&[u8; 32]> = if let Some(requested) = key_id.filter(|k| !k.trim().is_empty())
    {
        keyring
            .iter()
            .filter(|(id, _)| id == requested)
            .map(|(_, bytes)| bytes)
            .collect()
    } else {
        keyring.iter().map(|(_, bytes)| bytes).collect()
    };
    if candidates.is_empty() {
        return Err("未找到匹配的 OTA 验签公钥。".into());
    }
    for pubkey in candidates {
        let verifier = UnparsedPublicKey::new(&ED25519, pubkey);
        if verifier.verify(manifest_raw, &sig_bytes).is_ok() {
            return Ok(());
        }
    }
    Err("OTA 清单 Ed25519 签名校验失败，已拦截安装。".into())
}

pub(crate) fn sha256_file_hex(path: &Path) -> Result<(String, u64), String> {
    let mut file = fs::File::open(path).map_err(|e| format!("无法读取文件 {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("读取文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok((hex, total))
}

pub(crate) fn extract_verified_tar_gz(
    archive_path: &Path,
    expected_sha256: &str,
    expected_size: u64,
    max_archive_bytes: u64,
    dest_dir: &Path,
    required_files: &[&str],
) -> Result<(), String> {
    if expected_size == 0 || expected_size > max_archive_bytes {
        return Err("热更压缩包大小超出允许范围。".into());
    }
    let (actual_sha, actual_size) = sha256_file_hex(archive_path)?;
    if actual_size != expected_size || actual_size > max_archive_bytes {
        return Err("热更压缩包文件长度与签名清单不匹配。".into());
    }
    if !actual_sha.eq_ignore_ascii_case(expected_sha256.trim()) {
        return Err("热更压缩包 SHA-256 校验失败。".into());
    }

    let parent = dest_dir
        .parent()
        .ok_or_else(|| "无效的目标热更包路径。".to_owned())?;
    ensure_private_dir(parent)?;
    let staging = parent.join(format!(".staging-{}", Uuid::new_v4().simple()));
    ensure_private_dir(&staging)?;

    let extract_res = (|| -> Result<(), String> {
        let file = fs::File::open(archive_path).map_err(|e| format!("无法打开压缩包: {e}"))?;
        let decoder = GzDecoder::new(file);
        let mut archive = Archive::new(decoder);
        archive.set_preserve_permissions(false);
        archive.set_preserve_mtime(false);
        archive.set_unpack_xattrs(false);

        let mut total_unpacked: u64 = 0;
        let mut file_count: usize = 0;
        let entries = archive
            .entries()
            .map_err(|e| format!("解析 tar.gz 归档失败: {e}"))?;

        for entry_res in entries {
            let mut entry = entry_res.map_err(|e| format!("读取归档条目失败: {e}"))?;
            let entry_type = entry.header().entry_type();
            if entry_type == EntryType::XGlobalHeader
                || entry_type == EntryType::XHeader
                || entry_type == EntryType::GNULongName
                || entry_type == EntryType::GNULongLink
            {
                continue;
            }
            if entry_type != EntryType::Regular && entry_type != EntryType::Directory {
                return Err(format!("安全拦截：热更归档包含非法条目类型 ({entry_type:?})。"));
            }
            let rel_path = entry
                .path()
                .map_err(|e| format!("读取归档路径失败: {e}"))?
                .into_owned();
            let mut clean_rel = PathBuf::new();
            for comp in rel_path.components() {
                match comp {
                    Component::CurDir => {}
                    Component::Normal(part) => {
                        let s = part
                            .to_str()
                            .ok_or_else(|| "归档路径包含非 UTF-8 字符。".to_owned())?;
                        if s.is_empty() || s.contains('\0') || s.contains('\\') {
                            return Err("归档路径包含非法字符。".into());
                        }
                        clean_rel.push(part);
                    }
                    Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                        return Err("安全拦截：热更归档包含路径穿越或绝对路径。".into());
                    }
                }
            }
            if clean_rel.as_os_str().is_empty() {
                continue;
            }
            let out_path = staging.join(&clean_rel);
            if entry_type == EntryType::Directory {
                ensure_private_dir(&out_path)?;
                continue;
            }
            file_count += 1;
            if file_count > MAX_EXTRACTED_FILES {
                return Err("热更包解压文件数量超出上限。".into());
            }
            if let Some(out_parent) = out_path.parent() {
                ensure_private_dir(out_parent)?;
            }
            let mut out_file =
                fs::File::create(&out_path).map_err(|e| format!("写入解压文件失败: {e}"))?;
            let mut limited = (&mut entry).take(MAX_EXTRACTED_TOTAL_BYTES.saturating_sub(total_unpacked) + 1);
            let copied = std::io::copy(&mut limited, &mut out_file)
                .map_err(|e| format!("解压文件数据失败: {e}"))?;
            total_unpacked = total_unpacked.saturating_add(copied);
            if total_unpacked > MAX_EXTRACTED_TOTAL_BYTES {
                return Err("热更包解压总大小超出安全上限。".into());
            }
        }

        for required in required_files {
            if !staging.join(required).is_file() {
                return Err(format!("热更包缺少必需文件: {required}"));
            }
        }
        fs::write(staging.join(".ready"), format!("sha256:{actual_sha}\n"))
            .map_err(|e| format!("写入就绪标记失败: {e}"))?;
        Ok(())
    })();

    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(&staging);
        return Err(err);
    }

    if dest_dir.exists() {
        let _ = fs::remove_dir_all(dest_dir);
    }
    if let Err(err) = fs::rename(&staging, dest_dir) {
        let _ = fs::remove_dir_all(&staging);
        return Err(format!("激活热更包目录失败: {err}"));
    }
    Ok(())
}

fn check_manifest_compatibility(
    manifest: &OtaManifestPayload,
    state: &OtaPersistedState,
) -> Result<(), String> {
    if manifest.manifest_version != 1 {
        return Err(format!(
            "不支持的 OTA 清单格式版本: v{}",
            manifest.manifest_version
        ));
    }
    let expected_channel = if state.channel == "canary" {
        "canary"
    } else {
        "stable"
    };
    if manifest.channel != expected_channel {
        return Err(format!(
            "OTA 清单通道不匹配（清单 {}，当前 {}）。",
            manifest.channel, expected_channel
        ));
    }
    if manifest.sequence <= state.last_applied_sequence {
        return Err(format!(
            "拒绝回退或重复的 OTA 序号（清单 {} <= 当前 {}）。",
            manifest.sequence, state.last_applied_sequence
        ));
    }
    if manifest.min_host_api_version > HOST_API_VERSION {
        return Err(format!(
            "该更新需要升级 Keyline 桌面安装包（要求底层接口 v{}，当前 v{}）。",
            manifest.min_host_api_version, HOST_API_VERSION
        ));
    }
    for cap in &manifest.required_host_capabilities {
        if !HOST_CAPABILITIES.iter().any(|known| *known == cap.as_str()) {
            return Err(format!(
                "该更新依赖新版桌面底座能力 `{cap}`，请下载最新桌面安装包。"
            ));
        }
    }
    Ok(())
}

fn prune_unused_bundles(bundles_root: &Path, keep: &[&str], prefix: &str) {
    let Ok(entries) = fs::read_dir(bundles_root) else {
        return;
    };
    let mut candidates: Vec<(PathBuf, SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with(".staging-") {
            let _ = fs::remove_dir_all(&path);
            continue;
        }
        if !name.starts_with(prefix) || !path.is_dir() {
            continue;
        }
        if keep.iter().any(|k| *k == name) {
            continue;
        }
        let mtime = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(UNIX_EPOCH);
        candidates.push((path, mtime));
    }
    candidates.sort_by(|a, b| b.1.cmp(&a.1));
    for (stale, _) in candidates.into_iter().skip(MAX_RETAINED_BUNDLES_PER_KIND) {
        let _ = fs::remove_dir_all(stale);
    }
}

impl HotUiAssetState {
    pub(crate) fn load_initial(identifier: &str, embedded_version: &str) -> Self {
        let ota_root = pre_run_app_data_dir(identifier)
            .unwrap_or_else(|| std::env::temp_dir().join(format!("keyline-ota-{identifier}")))
            .join("ota");
        let this = Self {
            ota_root: Arc::new(RwLock::new(ota_root)),
            bundle_id: identifier.to_owned(),
            embedded_version: embedded_version.to_owned(),
            active_ui: Arc::new(RwLock::new(None)),
            state: Arc::new(RwLock::new(OtaPersistedState::default())),
        };
        this.hydrate_from_disk();
        this
    }

    pub(crate) fn reconcile_data_dir(&self, app_data_dir: PathBuf) {
        let next_root = app_data_dir.join("ota");
        let changed = {
            let mut guard = self.ota_root.write().unwrap_or_else(|e| e.into_inner());
            if *guard != next_root {
                *guard = next_root;
                true
            } else {
                false
            }
        };
        if changed {
            self.hydrate_from_disk();
        }
    }

    pub(crate) fn ota_root(&self) -> PathBuf {
        self.ota_root.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn state_path(&self) -> PathBuf {
        self.ota_root().join(OTA_STATE_FILENAME)
    }

    fn bundles_dir(&self) -> PathBuf {
        self.ota_root().join("bundles")
    }

    fn hydrate_from_disk(&self) {
        if !is_ota_enabled_for_bundle(&self.bundle_id) {
            if let Ok(mut ui) = self.active_ui.write() {
                *ui = None;
            }
            return;
        }
        let state_path = self.state_path();
        let mut persisted: OtaPersistedState = fs::read_to_string(&state_path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        let mut dirty = false;

        // 1. If a pure UI-only staged bundle is waiting for launch, promote it into trial.
        if persisted.pending_runtime.is_none() {
            if let Some(pending) = persisted.pending_ui.clone() {
                if !persisted.blocked_ui_versions.contains(&pending.version)
                    && compare_semver(&pending.version, &self.embedded_version) == Ordering::Greater
                {
                    if let Some(prev) = persisted.active_ui.take() {
                        if prev.healthy {
                            persisted.previous_ui = Some(prev);
                        }
                    }
                    persisted.active_ui = Some(ActiveBundleRecord {
                        version: pending.version,
                        release_id: pending.release_id,
                        commit_sha: pending.commit_sha,
                        sequence: pending.sequence,
                        embedded_baseline_version: self.embedded_version.clone(),
                        bundle_dir: pending.bundle_dir,
                        runtime_hash: None,
                        schema_version: None,
                        pre_ota_db_backup: None,
                        trial: true,
                        boot_attempts: 0,
                        healthy: false,
                        activated_at: now_ms(),
                    });
                    persisted.pending_ui = None;
                    dirty = true;
                } else {
                    persisted.pending_ui = None;
                    dirty = true;
                }
            }
        }

        // 2. Validate active UI against embedded baseline and boot-attempt watchdog.
        let mut loaded: Option<LoadedUiBundle> = None;
        if let Some(mut active) = persisted.active_ui.clone() {
            let embedded_newer_or_equal =
                compare_semver(&active.version, &self.embedded_version) != Ordering::Greater;
            let blocked = persisted.blocked_ui_versions.contains(&active.version);
            let trial_exhausted = active.trial && active.boot_attempts >= MAX_TRIAL_BOOT_ATTEMPTS;

            if embedded_newer_or_equal {
                persisted.active_ui = None;
                persisted.previous_ui = None;
                dirty = true;
            } else if blocked || trial_exhausted {
                if !blocked {
                    persisted.blocked_ui_versions.push(active.version.clone());
                }
                persisted.active_ui = None;
                if let Some(prev) = persisted.previous_ui.take() {
                    if compare_semver(&prev.version, &self.embedded_version) == Ordering::Greater
                        && !persisted.blocked_ui_versions.contains(&prev.version)
                    {
                        if let Ok(sub) = sanitize_bundle_subdir(&prev.bundle_dir) {
                            let dir = self.bundles_dir().join(sub);
                            if let Ok(bundle) = load_ui_bundle_from_dir(&dir, &prev.version) {
                                loaded = Some(bundle);
                                persisted.active_ui = Some(prev);
                            }
                        }
                    }
                }
                dirty = true;
            } else if let Ok(sub) = sanitize_bundle_subdir(&active.bundle_dir) {
                let dir = self.bundles_dir().join(sub);
                match load_ui_bundle_from_dir(&dir, &active.version) {
                    Ok(bundle) => {
                        if active.trial {
                            active.boot_attempts = active.boot_attempts.saturating_add(1);
                            persisted.active_ui = Some(active);
                            dirty = true;
                        }
                        loaded = Some(bundle);
                    }
                    Err(_) => {
                        persisted.active_ui = None;
                        dirty = true;
                    }
                }
            } else {
                persisted.active_ui = None;
                dirty = true;
            }
        }

        // 3. Clean stale runtime overrides when a newer native installer was installed.
        if let Some(active_rt) = persisted.active_runtime.as_ref() {
            if compare_semver(&active_rt.version, &self.embedded_version) != Ordering::Greater {
                persisted.active_runtime = None;
                persisted.previous_runtime = None;
                dirty = true;
            }
        }

        if dirty {
            let _ = write_json_atomic(&state_path, &persisted);
        }
        if let Ok(mut ui) = self.active_ui.write() {
            *ui = loaded;
        }
        if let Ok(mut st) = self.state.write() {
            *st = persisted;
        }
    }

    pub(crate) fn host_runtime_info(&self) -> HostRuntimeInfo {
        let st = self.state.read().unwrap_or_else(|e| e.into_inner());
        let (active_ui_version, active_ui_source, active_ui_trial) = match st.active_ui.as_ref() {
            Some(rec) => (rec.version.clone(), "ota".to_owned(), rec.trial),
            None => (self.embedded_version.clone(), "embedded".to_owned(), false),
        };
        let (active_runtime_version, active_runtime_source, active_runtime_trial) =
            match st.active_runtime.as_ref() {
                Some(rec) => (rec.version.clone(), "ota".to_owned(), rec.trial),
                None => (self.embedded_version.clone(), "embedded".to_owned(), false),
            };
        HostRuntimeInfo {
            host_version: self.embedded_version.clone(),
            host_api_version: HOST_API_VERSION,
            host_capabilities: HOST_CAPABILITIES.iter().map(|s| (*s).to_owned()).collect(),
            embedded_version: self.embedded_version.clone(),
            active_ui_version,
            active_ui_source,
            active_ui_trial,
            pending_ui_version: st.pending_ui.as_ref().map(|p| p.version.clone()),
            active_runtime_version,
            active_runtime_source,
            active_runtime_trial,
            pending_runtime_version: st.pending_runtime.as_ref().map(|p| p.version.clone()),
            channel: st.channel.clone(),
            ota_enabled: is_ota_enabled_for_bundle(&self.bundle_id),
            platform: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            bundle_id: self.bundle_id.clone(),
            last_applied_sequence: st.last_applied_sequence,
        }
    }

    pub(crate) fn set_channel(&self, channel: &str) -> Result<HostRuntimeInfo, String> {
        let clean = match channel.trim() {
            "canary" => "canary",
            "stable" => "stable",
            _ => return Err("仅支持 stable 或 canary 更新通道。".into()),
        };
        {
            let mut st = self.state.write().unwrap_or_else(|e| e.into_inner());
            st.channel = clean.to_owned();
            write_json_atomic(&self.state_path(), &*st)?;
        }
        Ok(self.host_runtime_info())
    }

    pub(crate) fn mark_ui_healthy(&self, version: &str) -> Result<bool, String> {
        let mut st = self.state.write().unwrap_or_else(|e| e.into_inner());
        let Some(active) = st.active_ui.as_mut() else {
            return Ok(false);
        };
        if active.version != version.trim() {
            return Ok(false);
        }
        if active.trial || !active.healthy {
            active.trial = false;
            active.healthy = true;
            active.boot_attempts = 0;
            write_json_atomic(&self.state_path(), &*st)?;
        }
        Ok(true)
    }

    pub(crate) fn rollback_trial_ui(&self, failed_version: &str) -> Result<bool, String> {
        let mut st = self.state.write().unwrap_or_else(|e| e.into_inner());
        let active_version = {
            let Some(active) = st.active_ui.as_ref() else {
                return Ok(false);
            };
            if !active.trial || active.version != failed_version.trim() {
                return Ok(false);
            }
            active.version.clone()
        };
        if !st.blocked_ui_versions.contains(&active_version) {
            st.blocked_ui_versions.push(active_version);
        }
        st.active_ui = None;

        let mut next_loaded = None;
        if let Some(prev) = st.previous_ui.take() {
            if compare_semver(&prev.version, &self.embedded_version) == Ordering::Greater
                && !st.blocked_ui_versions.contains(&prev.version)
            {
                if let Ok(sub) = sanitize_bundle_subdir(&prev.bundle_dir) {
                    let dir = self.bundles_dir().join(sub);
                    if let Ok(bundle) = load_ui_bundle_from_dir(&dir, &prev.version) {
                        next_loaded = Some(bundle);
                        st.active_ui = Some(prev);
                    }
                }
            }
        }
        write_json_atomic(&self.state_path(), &*st)?;
        if let Ok(mut ui) = self.active_ui.write() {
            *ui = next_loaded;
        }
        Ok(true)
    }

    pub(crate) fn rollback_all_to_embedded(&self) -> Result<HostRuntimeInfo, String> {
        {
            let mut st = self.state.write().unwrap_or_else(|e| e.into_inner());
            st.active_ui = None;
            st.previous_ui = None;
            st.pending_ui = None;
            st.active_runtime = None;
            st.previous_runtime = None;
            st.pending_runtime = None;
            write_json_atomic(&self.state_path(), &*st)?;
        }
        if let Ok(mut ui) = self.active_ui.write() {
            *ui = None;
        }
        Ok(self.host_runtime_info())
    }

    pub(crate) fn stage_verified_bundle_with_keyring(
        &self,
        manifest_raw: &[u8],
        signature_b64: &str,
        key_id: Option<&str>,
        ui_archive_path: Option<&Path>,
        runtime_archive_path: Option<&Path>,
        pre_ota_db_backup: Option<String>,
        keyring: &[(String, [u8; 32])],
    ) -> Result<Value, String> {
        if !is_ota_enabled_for_bundle(&self.bundle_id) && keyring.is_empty() {
            return Err("当前开发版未启用线上 OTA 热更新。".into());
        }
        verify_manifest_signature(manifest_raw, signature_b64, key_id, keyring)?;
        let manifest: OtaManifestPayload = serde_json::from_slice(manifest_raw)
            .map_err(|e| format!("解析 OTA 清单失败: {e}"))?;

        let snapshot = self.state.read().unwrap_or_else(|e| e.into_inner()).clone();
        check_manifest_compatibility(&manifest, &snapshot)?;

        if ui_archive_path.is_none() && runtime_archive_path.is_none() {
            return Err("至少需要提供一个待暂存的 UI 或运行时热更包。".into());
        }

        let short_release: String = manifest
            .release_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
            .take(40)
            .collect();
        let short_sha: String = manifest
            .commit_sha
            .chars()
            .filter(|c| c.is_ascii_hexdigit())
            .take(12)
            .collect();
        if short_release.is_empty() || short_sha.is_empty() {
            return Err("OTA 清单缺少有效的 releaseId 或 commitSha。".into());
        }

        let bundles_root = self.bundles_dir();
        ensure_private_dir(&bundles_root)?;

        let mut staged_ui: Option<StagedBundleRecord> = None;
        if let Some(ui_path) = ui_archive_path {
            let desc = manifest
                .ui
                .as_ref()
                .ok_or_else(|| "OTA 清单未包含 UI 热更包描述。".to_owned())?;
            if snapshot.blocked_ui_versions.contains(&desc.version) {
                return Err(format!("UI 版本 {} 曾启动失败并被拉黑，跳过安装。", desc.version));
            }
            if compare_semver(&desc.version, &self.embedded_version) != Ordering::Greater {
                return Err("目标 UI 版本不高于当前安装包内置版本。".into());
            }
            let dir_name = format!("ui-{short_release}-{short_sha}");
            sanitize_bundle_subdir(&dir_name)?;
            let dest = bundles_root.join(&dir_name);
            extract_verified_tar_gz(
                ui_path,
                &desc.sha256,
                desc.size,
                MAX_UI_ARCHIVE_BYTES,
                &dest,
                REQUIRED_UI_FILES,
            )?;
            let _ = load_ui_bundle_from_dir(&dest, &desc.version)?;
            staged_ui = Some(StagedBundleRecord {
                version: desc.version.clone(),
                release_id: manifest.release_id.clone(),
                commit_sha: manifest.commit_sha.clone(),
                sequence: manifest.sequence,
                bundle_dir: dir_name,
                runtime_hash: None,
                schema_version: None,
                pre_ota_db_backup: None,
                staged_at: now_ms(),
            });
        }

        let mut staged_runtime: Option<StagedBundleRecord> = None;
        if let Some(rt_path) = runtime_archive_path {
            let desc = manifest
                .runtime
                .as_ref()
                .ok_or_else(|| "OTA 清单未包含后台运行时热更包描述。".to_owned())?;
            if snapshot.blocked_runtime_versions.contains(&desc.version) {
                return Err(format!(
                    "后台运行时版本 {} 曾启动失败并被拉黑，跳过安装。",
                    desc.version
                ));
            }
            if compare_semver(&desc.version, &self.embedded_version) != Ordering::Greater {
                return Err("目标后台运行时版本不高于当前安装包内置版本。".into());
            }
            let dir_name = format!("runtime-{short_release}-{short_sha}");
            sanitize_bundle_subdir(&dir_name)?;
            let dest = bundles_root.join(&dir_name);
            extract_verified_tar_gz(
                rt_path,
                &desc.sha256,
                desc.size,
                MAX_RUNTIME_ARCHIVE_BYTES,
                &dest,
                REQUIRED_RUNTIME_FILES,
            )?;
            let computed_hash = crate::updater::compute_runtime_hash_from_dir(&dest)?;
            if let Some(expected_hash) = desc.runtime_hash.as_deref().filter(|s| !s.is_empty()) {
                if !computed_hash.eq_ignore_ascii_case(expected_hash) {
                    let _ = fs::remove_dir_all(&dest);
                    return Err("后台运行时内容哈希与清单不一致。".into());
                }
            }
            staged_runtime = Some(StagedBundleRecord {
                version: desc.version.clone(),
                release_id: manifest.release_id.clone(),
                commit_sha: manifest.commit_sha.clone(),
                sequence: manifest.sequence,
                bundle_dir: dir_name,
                runtime_hash: Some(computed_hash),
                schema_version: desc.schema_version,
                pre_ota_db_backup,
                staged_at: now_ms(),
            });
        }

        let ui_only = staged_ui.is_some() && staged_runtime.is_none();
        {
            let mut st = self.state.write().unwrap_or_else(|e| e.into_inner());
            if let Some(ui) = staged_ui.clone() {
                st.pending_ui = Some(ui);
            }
            if let Some(rt) = staged_runtime.clone() {
                st.pending_runtime = Some(rt);
            }
            write_json_atomic(&self.state_path(), &*st)?;

            let mut keep_ui: Vec<&str> = Vec::new();
            if let Some(a) = st.active_ui.as_ref() {
                keep_ui.push(&a.bundle_dir);
            }
            if let Some(p) = st.previous_ui.as_ref() {
                keep_ui.push(&p.bundle_dir);
            }
            if let Some(n) = st.pending_ui.as_ref() {
                keep_ui.push(&n.bundle_dir);
            }
            prune_unused_bundles(&bundles_root, &keep_ui, "ui-");

            let mut keep_rt: Vec<&str> = Vec::new();
            if let Some(a) = st.active_runtime.as_ref() {
                keep_rt.push(&a.bundle_dir);
            }
            if let Some(p) = st.previous_runtime.as_ref() {
                keep_rt.push(&p.bundle_dir);
            }
            if let Some(n) = st.pending_runtime.as_ref() {
                keep_rt.push(&n.bundle_dir);
            }
            prune_unused_bundles(&bundles_root, &keep_rt, "runtime-");
        }

        Ok(json!({
            "ok": true,
            "releaseId": manifest.release_id,
            "sequence": manifest.sequence,
            "uiOnly": ui_only,
            "stagedUiVersion": staged_ui.map(|u| u.version),
            "stagedRuntimeVersion": staged_runtime.map(|r| r.version),
        }))
    }

    pub(crate) fn stage_verified_bundle(&self, args: Value) -> Result<Value, String> {
        let manifest_raw = args
            .get("manifestRaw")
            .and_then(Value::as_str)
            .ok_or_else(|| "缺少 OTA 原始清单内容。".to_owned())?;
        let signature_b64 = args
            .get("signature")
            .and_then(Value::as_str)
            .ok_or_else(|| "缺少 OTA Ed25519 签名。".to_owned())?;
        let key_id = args.get("keyId").and_then(Value::as_str);
        let ui_archive = args.get("uiArchivePath").and_then(Value::as_str).map(PathBuf::from);
        let runtime_archive = args
            .get("runtimeArchivePath")
            .and_then(Value::as_str)
            .map(PathBuf::from);
        let pre_ota_db_backup = args
            .get("preOtaDbBackupPath")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let keyring = runtime_keyring(&self.bundle_id);
        self.stage_verified_bundle_with_keyring(
            manifest_raw.as_bytes(),
            signature_b64,
            key_id,
            ui_archive.as_deref(),
            runtime_archive.as_deref(),
            pre_ota_db_backup,
            &keyring,
        )
    }

    pub(crate) fn activate_pending_ui_live(&self) -> Result<Option<String>, String> {
        let mut st = self.state.write().unwrap_or_else(|e| e.into_inner());
        let Some(pending) = st.pending_ui.clone() else {
            return Ok(None);
        };
        let sub = sanitize_bundle_subdir(&pending.bundle_dir)?;
        let dir = self.bundles_dir().join(sub);
        let loaded = load_ui_bundle_from_dir(&dir, &pending.version)?;

        if let Some(prev) = st.active_ui.take() {
            if prev.healthy {
                st.previous_ui = Some(prev);
            }
        }
        let version = pending.version.clone();
        st.last_applied_sequence = st.last_applied_sequence.max(pending.sequence);
        st.active_ui = Some(ActiveBundleRecord {
            version: pending.version,
            release_id: pending.release_id,
            commit_sha: pending.commit_sha,
            sequence: pending.sequence,
            embedded_baseline_version: self.embedded_version.clone(),
            bundle_dir: pending.bundle_dir,
            runtime_hash: None,
            schema_version: None,
            pre_ota_db_backup: None,
            trial: true,
            boot_attempts: 1,
            healthy: false,
            activated_at: now_ms(),
        });
        st.pending_ui = None;
        write_json_atomic(&self.state_path(), &*st)?;

        if let Ok(mut ui) = self.active_ui.write() {
            *ui = Some(loaded);
        }
        Ok(Some(version))
    }

    pub(crate) fn promote_pending_runtime(&self) -> Result<Option<ActiveBundleRecord>, String> {
        let mut st = self.state.write().unwrap_or_else(|e| e.into_inner());
        let Some(pending) = st.pending_runtime.clone() else {
            return Ok(None);
        };
        let sub = sanitize_bundle_subdir(&pending.bundle_dir)?;
        let dir = self.bundles_dir().join(sub);
        if !dir.join(".ready").is_file() || !dir.join("agent-runner.mjs").is_file() {
            return Err("暂存的后台运行时热更包不完整。".into());
        }
        if let Some(prev) = st.active_runtime.take() {
            if prev.healthy {
                st.previous_runtime = Some(prev);
            }
        }
        let record = ActiveBundleRecord {
            version: pending.version,
            release_id: pending.release_id,
            commit_sha: pending.commit_sha,
            sequence: pending.sequence,
            embedded_baseline_version: self.embedded_version.clone(),
            bundle_dir: pending.bundle_dir,
            runtime_hash: pending.runtime_hash,
            schema_version: pending.schema_version,
            pre_ota_db_backup: pending.pre_ota_db_backup,
            trial: true,
            boot_attempts: 1,
            healthy: false,
            activated_at: now_ms(),
        };
        st.last_applied_sequence = st.last_applied_sequence.max(record.sequence);
        st.active_runtime = Some(record.clone());
        st.pending_runtime = None;
        write_json_atomic(&self.state_path(), &*st)?;
        Ok(Some(record))
    }

    pub(crate) fn mark_runtime_healthy(&self) -> Result<(), String> {
        let mut st = self.state.write().unwrap_or_else(|e| e.into_inner());
        let Some(active) = st.active_runtime.as_mut() else {
            return Ok(());
        };
        if active.trial || !active.healthy {
            active.trial = false;
            active.healthy = true;
            active.boot_attempts = 0;
            write_json_atomic(&self.state_path(), &*st)?;
        }
        Ok(())
    }

    pub(crate) fn rollback_trial_runtime(&self, agent_data_dir: &Path) -> Result<bool, String> {
        let mut st = self.state.write().unwrap_or_else(|e| e.into_inner());
        let Some(active) = st.active_runtime.take() else {
            return Ok(false);
        };
        if !st.blocked_runtime_versions.contains(&active.version) {
            st.blocked_runtime_versions.push(active.version.clone());
        }

        // If this failed OTA crossed a SQLite schema version and captured a pre-OTA snapshot,
        // quarantine the migrated DB and restore the clean snapshot before booting the previous runtime.
        if let Some(backup_rel_or_abs) = active.pre_ota_db_backup.as_deref() {
            let backup_path = PathBuf::from(backup_rel_or_abs);
            let live_db = agent_data_dir.join("agent.sqlite");
            if backup_path.is_file() && live_db.is_file() {
                let quarantine_dir = agent_data_dir.join("quarantine");
                let _ = ensure_private_dir(&quarantine_dir);
                let stamp = now_ms();
                let quarantined =
                    quarantine_dir.join(format!("agent-failed-ota-{}-{stamp}.sqlite", active.version));
                if fs::rename(&live_db, &quarantined).is_ok() {
                    let _ = fs::remove_file(agent_data_dir.join("agent.sqlite-wal"));
                    let _ = fs::remove_file(agent_data_dir.join("agent.sqlite-shm"));
                    if fs::copy(&backup_path, &live_db).is_err() {
                        let _ = fs::rename(&quarantined, &live_db);
                    }
                }
            }
        }

        if let Some(prev) = st.previous_runtime.take() {
            if compare_semver(&prev.version, &self.embedded_version) == Ordering::Greater
                && !st.blocked_runtime_versions.contains(&prev.version)
            {
                if let Ok(sub) = sanitize_bundle_subdir(&prev.bundle_dir) {
                    if self.bundles_dir().join(sub).join("agent-runner.mjs").is_file() {
                        st.active_runtime = Some(prev);
                    }
                }
            }
        }
        write_json_atomic(&self.state_path(), &*st)?;
        Ok(true)
    }

    pub(crate) fn resolve_active_runtime_dir(&self) -> Option<PathBuf> {
        if !is_ota_enabled_for_bundle(&self.bundle_id) {
            return None;
        }
        let st = self.state.read().ok()?;
        let active = st.active_runtime.as_ref()?;
        if compare_semver(&active.version, &self.embedded_version) != Ordering::Greater {
            return None;
        }
        if st.blocked_runtime_versions.contains(&active.version) {
            return None;
        }
        let sub = sanitize_bundle_subdir(&active.bundle_dir).ok()?;
        let dir = self.bundles_dir().join(sub);
        if dir.join(".ready").is_file() && dir.join("agent-runner.mjs").is_file() {
            Some(dir)
        } else {
            None
        }
    }

    pub(crate) fn has_pending_runtime(&self) -> bool {
        self.state
            .read()
            .ok()
            .and_then(|st| st.pending_runtime.as_ref().map(|_| true))
            .unwrap_or(false)
    }

    pub(crate) fn active_trial_ui_version(&self) -> Option<String> {
        let st = self.state.read().ok()?;
        let active = st.active_ui.as_ref()?;
        if active.trial {
            Some(active.version.clone())
        } else {
            None
        }
    }
}

pub(crate) fn reload_all_ui_webviews(app: &AppHandle) {
    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        for (label, window) in app_clone.webview_windows() {
            // Never reload isolated third-party embedded browser webviews.
            if label.starts_with("kl-btab-") {
                continue;
            }
            let _ = window.reload();
        }
    });
}

pub(crate) fn arm_ui_boot_watchdog(app: &AppHandle, trial_version: String) {
    let handle = app.clone();
    let _ = thread::Builder::new()
        .name("keyline-ota-ui-watchdog".into())
        .spawn(move || {
            thread::sleep(UI_WATCHDOG_TIMEOUT);
            let ota = handle.state::<HotUiAssetState>();
            if ota.active_trial_ui_version().as_deref() == Some(trial_version.as_str()) {
                eprintln!(
                    "[keyline-ota] UI trial version {trial_version} failed to report healthy within {}s; rolling back",
                    UI_WATCHDOG_TIMEOUT.as_secs()
                );
                if ota.rollback_trial_ui(&trial_version).unwrap_or(false) {
                    reload_all_ui_webviews(&handle);
                    let _ = handle.emit("ota-state-changed", ota.host_runtime_info());
                }
            }
        });
}

#[tauri::command]
pub(crate) fn host_runtime_info(app: AppHandle) -> HostRuntimeInfo {
    app.state::<HotUiAssetState>().host_runtime_info()
}

#[tauri::command]
pub(crate) fn ota_mark_ui_healthy(
    window: WebviewWindow,
    version: String,
) -> Result<bool, String> {
    if !matches!(
        window.label(),
        "launcher" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL | "settings"
    ) {
        return Err("当前窗口无权上报界面健康状态。".into());
    }
    let ota = window.app_handle().state::<HotUiAssetState>();
    let changed = ota.mark_ui_healthy(&version)?;
    if changed {
        let _ = window
            .app_handle()
            .emit("ota-state-changed", ota.host_runtime_info());
    }
    Ok(changed)
}

#[tauri::command]
pub(crate) fn ota_report_ui_boot_failure(
    window: WebviewWindow,
    version: String,
    reason: Option<String>,
) -> Result<bool, String> {
    if !matches!(
        window.label(),
        "launcher" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL | "settings"
    ) {
        return Err("当前窗口无权触发界面回滚。".into());
    }
    eprintln!(
        "[keyline-ota] UI trial version {version} reported boot failure: {}",
        reason.as_deref().unwrap_or("unknown")
    );
    let app = window.app_handle();
    let ota = app.state::<HotUiAssetState>();
    let rolled_back = ota.rollback_trial_ui(&version)?;
    if rolled_back {
        reload_all_ui_webviews(app);
        let _ = app.emit("ota-state-changed", ota.host_runtime_info());
    }
    Ok(rolled_back)
}

#[tauri::command]
pub(crate) fn ota_apply_ui_reload(window: WebviewWindow) -> Result<HostRuntimeInfo, String> {
    if !matches!(
        window.label(),
        crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL | "settings"
    ) {
        return Err("请在工作台或设置窗口中刷新界面版本。".into());
    }
    let app = window.app_handle();
    let ota = app.state::<HotUiAssetState>();
    if ota.has_pending_runtime() {
        return Err("当前更新包含后台运行时变更，请通过完整热更流程重启后台后生效。".into());
    }
    if let Some(trial_version) = ota.activate_pending_ui_live()? {
        arm_ui_boot_watchdog(app, trial_version);
        reload_all_ui_webviews(app);
    }
    let info = ota.host_runtime_info();
    let _ = app.emit("ota-state-changed", &info);
    Ok(info)
}

#[tauri::command]
pub(crate) fn ota_set_channel(
    window: WebviewWindow,
    channel: String,
) -> Result<HostRuntimeInfo, String> {
    if !matches!(
        window.label(),
        crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL | "settings"
    ) {
        return Err("请在工作台或设置中切换更新通道。".into());
    }
    let app = window.app_handle();
    let ota = app.state::<HotUiAssetState>();
    let info = ota.set_channel(&channel)?;
    let _ = app.emit("ota-state-changed", &info);
    Ok(info)
}

#[tauri::command]
pub(crate) fn ota_rollback_to_embedded(window: WebviewWindow) -> Result<HostRuntimeInfo, String> {
    if !matches!(
        window.label(),
        crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL | "settings"
    ) {
        return Err("请在工作台或设置中重置内置基线版本。".into());
    }
    let app = window.app_handle();
    let ota = app.state::<HotUiAssetState>();
    let info = ota.rollback_all_to_embedded()?;
    reload_all_ui_webviews(app);
    let _ = app.emit("ota-state-changed", &info);
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::GzEncoder, Compression};
    use ring::{
        rand::SystemRandom,
        signature::{Ed25519KeyPair, KeyPair},
    };
    use tar::{Builder, Header};

    struct StaticEmbeddedAssets {
        files: HashMap<String, Vec<u8>>,
    }

    impl Assets<tauri::Wry> for StaticEmbeddedAssets {
        fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
            self.files
                .get(key.as_ref().trim_start_matches('/'))
                .map(|b| Cow::Borrowed(b.as_slice()))
        }

        fn iter(&self) -> Box<AssetsIter<'_>> {
            Box::new(std::iter::empty())
        }

        fn csp_hashes(&self, _html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
            Box::new(std::iter::empty())
        }
    }

    fn make_tar_gz(path: &Path, files: &[(&str, &[u8])]) {
        let out = fs::File::create(path).unwrap();
        let enc = GzEncoder::new(out, Compression::default());
        let mut tar = Builder::new(enc);
        for (name, content) in files {
            let mut header = Header::new_gnu();
            header.set_size(content.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            tar.append_data(&mut header, *name, *content).unwrap();
        }
        let enc = tar.into_inner().unwrap();
        enc.finish().unwrap();
    }

    fn gen_keypair() -> (Ed25519KeyPair, Vec<(String, [u8; 32])>) {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let kp = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let mut pub_bytes = [0u8; 32];
        pub_bytes.copy_from_slice(kp.public_key().as_ref());
        (kp, vec![("test-v1".to_owned(), pub_bytes)])
    }

    #[test]
    fn ed25519_verification_rejects_tampering_and_unconfigured_keyring() {
        let (kp, keyring) = gen_keypair();
        let raw = br#"{"manifestVersion":1,"sequence":1}"#;
        let sig = STANDARD.encode(kp.sign(raw).as_ref());

        assert!(verify_manifest_signature(raw, &sig, Some("test-v1"), &keyring).is_ok());
        assert!(verify_manifest_signature(raw, &sig, None, &keyring).is_ok());
        assert!(verify_manifest_signature(br#"{"manifestVersion":1,"sequence":2}"#, &sig, Some("test-v1"), &keyring).is_err());
        assert!(verify_manifest_signature(raw, &sig, Some("wrong-key"), &keyring).is_err());
        assert!(verify_manifest_signature(raw, &sig, Some("test-v1"), &[]).is_err());
    }

    #[test]
    fn tar_extraction_rejects_symlinks_and_path_traversal() {
        let dir = tempfile::tempdir().unwrap();
        let bad_symlink = dir.path().join("symlink.tar.gz");
        {
            let out = fs::File::create(&bad_symlink).unwrap();
            let enc = GzEncoder::new(out, Compression::default());
            let mut tar = Builder::new(enc);
            let mut header = Header::new_gnu();
            header.set_entry_type(EntryType::Symlink);
            header.set_size(0);
            header.set_cksum();
            tar.append_link(&mut header, "evil-link", "/etc/passwd")
                .unwrap();
            tar.into_inner().unwrap().finish().unwrap();
        }
        let (sha, size) = sha256_file_hex(&bad_symlink).unwrap();
        let err = extract_verified_tar_gz(
            &bad_symlink,
            &sha,
            size,
            MAX_UI_ARCHIVE_BYTES,
            &dir.path().join("out"),
            &[],
        )
        .unwrap_err();
        assert!(err.contains("非法条目类型"));
    }

    #[test]
    fn hot_swap_assets_isolates_bundles_and_rolls_back_failed_trial() {
        let dir = tempfile::tempdir().unwrap();
        let ui_archive = dir.path().join("ui-0.5.1.tar.gz");
        make_tar_gz(
            &ui_archive,
            &[
                ("index.html", b"<html>v0.5.1-ui</html>"),
                ("remote.html", b"<html>v0.5.1-remote</html>"),
                ("assets/app-new.js", b"console.log('new');"),
            ],
        );
        let (ui_sha, ui_size) = sha256_file_hex(&ui_archive).unwrap();

        let (kp, keyring) = gen_keypair();
        let manifest_json = json!({
            "manifestVersion": 1,
            "sequence": 10,
            "channel": "stable",
            "releaseId": "2026.12.26-01",
            "commitSha": "abcdef1234567890",
            "minHostApiVersion": HOST_API_VERSION,
            "requiredHostCapabilities": ["hot_ui.v1"],
            "ui": {
                "version": "0.5.1",
                "sha256": ui_sha,
                "size": ui_size,
            }
        });
        let raw_manifest = serde_json::to_vec(&manifest_json).unwrap();
        let sig = STANDARD.encode(kp.sign(&raw_manifest).as_ref());

        let hot_state = HotUiAssetState::load_initial("dev.keyline.launcher", "0.5.0");
        hot_state.reconcile_data_dir(dir.path().to_path_buf());

        let mut embedded_files = HashMap::new();
        embedded_files.insert("index.html".into(), b"<html>embedded-0.5.0</html>".to_vec());
        embedded_files.insert("assets/old-only.js".into(), b"console.log('old');".to_vec());
        let assets = HotSwapAssets::new(
            Box::new(StaticEmbeddedAssets {
                files: embedded_files,
            }),
            hot_state.clone(),
        );

        // Before staging: serves embedded baseline.
        assert_eq!(
            assets.get(&AssetKey::from("index.html")).unwrap().as_ref(),
            b"<html>embedded-0.5.0</html>"
        );

        // Stage & live-activate UI bundle.
        let staged = hot_state
            .stage_verified_bundle_with_keyring(
                &raw_manifest,
                &sig,
                Some("test-v1"),
                Some(&ui_archive),
                None,
                None,
                &keyring,
            )
            .expect("valid signed UI bundle should stage");
        assert_eq!(staged["uiOnly"], json!(true));

        let activated = hot_state.activate_pending_ui_live().unwrap();
        assert_eq!(activated.as_deref(), Some("0.5.1"));

        // Serves hot UI bundle exclusively — MUST NOT leak old embedded assets!
        assert_eq!(
            assets.get(&AssetKey::from("index.html")).unwrap().as_ref(),
            b"<html>v0.5.1-ui</html>"
        );
        assert_eq!(
            assets
                .get(&AssetKey::from("assets/app-new.js"))
                .unwrap()
                .as_ref(),
            b"console.log('new');"
        );
        assert!(assets.get(&AssetKey::from("assets/old-only.js")).is_none());

        // Simulate trial boot failure -> rolls back to embedded and blocks 0.5.1.
        assert!(hot_state.rollback_trial_ui("0.5.1").unwrap());
        assert_eq!(
            assets.get(&AssetKey::from("index.html")).unwrap().as_ref(),
            b"<html>embedded-0.5.0</html>"
        );
        assert_eq!(hot_state.host_runtime_info().active_ui_source, "embedded");

        // Re-staging blocked version is refused.
        let retry_manifest = json!({
            "manifestVersion": 1,
            "sequence": 11,
            "channel": "stable",
            "releaseId": "2026.12.26-02",
            "commitSha": "abcdef1234567890",
            "minHostApiVersion": HOST_API_VERSION,
            "requiredHostCapabilities": ["hot_ui.v1"],
            "ui": {
                "version": "0.5.1",
                "sha256": ui_sha,
                "size": ui_size,
            }
        });
        let raw_retry = serde_json::to_vec(&retry_manifest).unwrap();
        let sig_retry = STANDARD.encode(kp.sign(&raw_retry).as_ref());
        let err = hot_state
            .stage_verified_bundle_with_keyring(
                &raw_retry,
                &sig_retry,
                Some("test-v1"),
                Some(&ui_archive),
                None,
                None,
                &keyring,
            )
            .unwrap_err();
        assert!(err.contains("拉黑"));
    }

    #[test]
    fn runtime_ota_rollback_restores_pre_ota_sqlite_backup() {
        let dir = tempfile::tempdir().unwrap();
        let agent_dir = dir.path().join("agent");
        ensure_private_dir(&agent_dir).unwrap();
        let live_db = agent_dir.join("agent.sqlite");
        let backup_db = agent_dir.join("pre-ota-backup.sqlite");
        fs::write(&live_db, b"corrupted-or-migrated-schema-v99").unwrap();
        fs::write(&backup_db, b"clean-schema-v41").unwrap();

        let rt_archive = dir.path().join("runtime-0.5.2.tar.gz");
        make_tar_gz(
            &rt_archive,
            &[
                ("agent-runner.mjs", b"export const v = 2;"),
                ("mcp-stdio-bridge.mjs", b"export const m = 2;"),
                ("runtime-broker.mjs", b"export const b = 2;"),
            ],
        );
        let (rt_sha, rt_size) = sha256_file_hex(&rt_archive).unwrap();

        let (kp, keyring) = gen_keypair();
        let manifest_json = json!({
            "manifestVersion": 1,
            "sequence": 20,
            "channel": "stable",
            "releaseId": "2026.12.26-rt",
            "commitSha": "112233445566",
            "minHostApiVersion": HOST_API_VERSION,
            "requiredHostCapabilities": ["hot_runtime.v1"],
            "runtime": {
                "version": "0.5.2",
                "sha256": rt_sha,
                "size": rt_size,
                "schemaVersion": 42
            }
        });
        let raw_manifest = serde_json::to_vec(&manifest_json).unwrap();
        let sig = STANDARD.encode(kp.sign(&raw_manifest).as_ref());

        let hot_state = HotUiAssetState::load_initial("dev.keyline.launcher", "0.5.0");
        hot_state.reconcile_data_dir(dir.path().to_path_buf());
        hot_state
            .stage_verified_bundle_with_keyring(
                &raw_manifest,
                &sig,
                Some("test-v1"),
                None,
                Some(&rt_archive),
                Some(backup_db.to_string_lossy().into_owned()),
                &keyring,
            )
            .unwrap();

        let promoted = hot_state.promote_pending_runtime().unwrap().unwrap();
        assert_eq!(promoted.version, "0.5.2");
        assert!(hot_state.resolve_active_runtime_dir().is_some());

        // Simulate failed runtime startup -> rollback restores backup DB & clears active runtime.
        assert!(hot_state.rollback_trial_runtime(&agent_dir).unwrap());
        assert!(hot_state.resolve_active_runtime_dir().is_none());
        assert_eq!(fs::read(&live_db).unwrap(), b"clean-schema-v41");
    }

    #[test]
    fn host_capability_gating_rejects_incompatible_manifest() {
        let dir = tempfile::tempdir().unwrap();
        let ui_archive = dir.path().join("ui.tar.gz");
        make_tar_gz(
            &ui_archive,
            &[("index.html", b"hi"), ("remote.html", b"hi")],
        );
        let (sha, size) = sha256_file_hex(&ui_archive).unwrap();
        let (kp, keyring) = gen_keypair();
        let manifest_json = json!({
            "manifestVersion": 1,
            "sequence": 1,
            "channel": "stable",
            "releaseId": "2026.12.26-cap",
            "commitSha": "deadbeef1234",
            "minHostApiVersion": HOST_API_VERSION + 1,
            "requiredHostCapabilities": ["future_native_api.v1"],
            "ui": { "version": "0.6.0", "sha256": sha, "size": size }
        });
        let raw = serde_json::to_vec(&manifest_json).unwrap();
        let sig = STANDARD.encode(kp.sign(&raw).as_ref());

        let hot_state = HotUiAssetState::load_initial("dev.keyline.launcher", "0.5.0");
        hot_state.reconcile_data_dir(dir.path().to_path_buf());
        let err = hot_state
            .stage_verified_bundle_with_keyring(
                &raw,
                &sig,
                Some("test-v1"),
                Some(&ui_archive),
                None,
                None,
                &keyring,
            )
            .unwrap_err();
        assert!(err.contains("升级 Keyline 桌面安装包"));
    }
}
