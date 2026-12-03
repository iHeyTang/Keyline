use std::{
    collections::BTreeSet,
    fs::{self, File},
    io::Read,
    path::Path,
    sync::LazyLock,
};

use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use tauri::{
    http::{Method, Request, Response, StatusCode, Uri},
    AppHandle, Manager,
};

use super::{enabled, friendly, is_link, packages, read_enablement, ExtensionStore};

pub(crate) const SCHEME: &str = "keyline-view";
const MATCHER_FRAME_PATH: &str = "/__matcher__/runner.html";
const COMMAND_FRAME_NAME: &str = "__command__.html";
const HTML_CONTENT_TYPE: &str = "text/html; charset=utf-8";
const TEXT_SELECTION_STYLE: &str = include_str!("../../../src/shared/text-selection.css");
const DESIGN_TOKENS: &str = include_str!("../../../packages/ui/tokens.css");
const VIEW_APPEARANCE_BRIDGE: &str = include_str!("view_appearance.js");
static VIEW_APPEARANCE_HASH: LazyLock<String> = LazyLock::new(|| {
    format!(
        " 'sha256-{}'",
        STANDARD.encode(Sha256::digest(VIEW_APPEARANCE_BRIDGE.as_bytes()))
    )
});
const BUNDLE_PREFIX: &str = "view-";
const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_MATCHER_BYTES: u64 = 2 * 1024 * 1024;
const MAX_COMMAND_BYTES: u64 = 128 * 1024;
const MAX_BUNDLE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_ENTRIES: usize = 256;
const MAX_DEPTH: usize = 8;

pub(super) fn allowed_window(label: &str) -> bool {
    matches!(
        label,
        "launcher" | "context" | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
    )
}

fn safe_segment(segment: &str) -> bool {
    if segment.is_empty()
        || segment.len() > 100
        || segment.starts_with('.')
        || segment.ends_with('.')
    {
        return false;
    }
    if !segment
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return false;
    }
    let stem = segment
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !(stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit())
}

fn safe_path(path: &str) -> bool {
    path.len() <= 512 && path.split('/').count() <= MAX_DEPTH && path.split('/').all(safe_segment)
}

pub(super) fn html_path(path: &str) -> bool {
    safe_path(path)
        && !path.eq_ignore_ascii_case(COMMAND_FRAME_NAME)
        && content_type(path) == Some(HTML_CONTENT_TYPE)
}

pub(super) fn matcher_path(path: &str) -> bool {
    safe_path(path) && content_type(path) == Some("text/javascript; charset=utf-8")
}

fn content_type(path: &str) -> Option<&'static str> {
    let (_, extension) = path.rsplit_once('.')?;
    Some(match extension.to_ascii_lowercase().as_str() {
        "html" => HTML_CONTENT_TYPE,
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        _ => return None,
    })
}

pub(super) fn bundle_name(name: &str) -> bool {
    name.strip_prefix(BUNDLE_PREFIX).is_some_and(|suffix| {
        suffix.len() == 12 && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
    })
}

pub(super) fn stage_bundle(
    source: &Path,
    directory: &Path,
    entry: &str,
) -> Result<tempfile::TempDir, String> {
    let staging = new_bundle(directory)?;
    let mut snapshot = Snapshot {
        paths: BTreeSet::new(),
        bytes: 0,
    };
    snapshot.copy_directory(source, staging.path(), "")?;
    if !html_path(entry) || !staging.path().join(entry).is_file() {
        return Err(format!("找不到扩展页面 {entry}。"));
    }
    Ok(staging)
}

pub(super) fn new_bundle(directory: &Path) -> Result<tempfile::TempDir, String> {
    tempfile::Builder::new()
        .prefix(BUNDLE_PREFIX)
        .rand_bytes(12)
        .tempdir_in(directory)
        .map_err(friendly)
}

struct Snapshot {
    paths: BTreeSet<String>,
    bytes: u64,
}

impl Snapshot {
    fn copy_directory(
        &mut self,
        source: &Path,
        destination: &Path,
        prefix: &str,
    ) -> Result<(), String> {
        for entry in fs::read_dir(source).map_err(friendly)? {
            let entry = entry.map_err(friendly)?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| "扩展资源文件名无效。")?;
            if prefix.is_empty() && name == "keyline-extension.json" {
                continue;
            }
            let relative = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            if self.paths.len() >= MAX_ENTRIES
                || !safe_path(&relative)
                || relative.eq_ignore_ascii_case(COMMAND_FRAME_NAME)
                || !self.paths.insert(relative.to_ascii_lowercase())
            {
                return Err("扩展资源路径格式、数量或大小写冲突。".into());
            }
            let metadata = fs::symlink_metadata(entry.path()).map_err(friendly)?;
            if is_link(&metadata) {
                return Err("扩展资源不能包含链接。".into());
            }
            let target = destination.join(name);
            if metadata.is_dir() {
                fs::create_dir(&target).map_err(friendly)?;
                self.copy_directory(&entry.path(), &target, &relative)?;
            } else if metadata.is_file() && content_type(&relative).is_some() {
                let remaining = (MAX_BUNDLE_BYTES - self.bytes).min(MAX_FILE_BYTES);
                let payload = read_file(&entry.path(), remaining)?;
                self.bytes += payload.len() as u64;
                fs::write(&target, payload).map_err(friendly)?;
            } else {
                return Err(format!("扩展资源类型不受支持。{relative}"));
            }
        }
        Ok(())
    }
}

pub(super) fn prune_bundles(directory: &Path, active: &str) {
    if let Ok(entries) = fs::read_dir(directory) {
        for entry in entries.flatten() {
            if entry
                .file_name()
                .to_str()
                .is_some_and(|name| name != active && bundle_name(name))
            {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
}

fn read_file(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let meta = fs::symlink_metadata(path).map_err(friendly)?;
    if is_link(&meta) || !meta.is_file() || meta.len() > limit {
        return Err("扩展资源不是普通文件或已超出大小限制。".into());
    }
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(limit + 1).read_to_end(&mut bytes))
        .map_err(friendly)?;
    if bytes.len() as u64 > limit {
        return Err("扩展资源超出大小限制。".into());
    }
    Ok(bytes)
}

fn read_asset(directory: &Path, path: &str, limit: u64) -> Result<Vec<u8>, String> {
    let mut file = directory.to_path_buf();
    let mut parts = path.split('/').peekable();
    while let Some(part) = parts.next() {
        file.push(part);
        if parts.peek().is_some() {
            let metadata = fs::symlink_metadata(&file).map_err(friendly)?;
            if is_link(&metadata) || !metadata.is_dir() {
                return Err("扩展资源目录无效。".into());
            }
        }
    }
    read_file(&file, limit)
}

pub(super) fn read_matcher(directory: &Path, path: &str) -> Result<String, String> {
    if !matcher_path(path) {
        return Err("扩展匹配器需要使用有效的 JavaScript 文件路径。".into());
    }
    let bytes = read_asset(directory, path, MAX_MATCHER_BYTES)?;
    String::from_utf8(bytes).map_err(|_| "扩展匹配器需要使用 UTF-8 编码。".into())
}

pub(super) fn read_command(directory: &Path, path: &str, web: bool) -> Result<String, String> {
    if !matcher_path(path) {
        return Err("扩展命令需要有效的 JavaScript 文件路径。".into());
    }
    let limit = if web {
        MAX_MATCHER_BYTES
    } else {
        MAX_COMMAND_BYTES
    };
    let bytes = read_asset(directory, path, limit)?;
    String::from_utf8(bytes).map_err(|_| "扩展命令需要使用 UTF-8 编码。".into())
}

fn protocol_address(uri: &Uri) -> bool {
    matches!(
        (uri.scheme_str(), uri.host()),
        (Some(SCHEME), Some("localhost"))
            | (Some("http" | "https"), Some("keyline-view.localhost"))
    )
}

fn reserved_frame_origin(uri: &Uri) -> bool {
    let authority = uri.authority().map(|authority| authority.as_str());
    matches!(
        (uri.scheme_str(), authority),
        (Some(SCHEME), Some("localhost"))
            | (Some("http" | "https"), Some("keyline-view.localhost"))
    ) && uri.query().is_none()
}

fn matcher_frame_address(uri: &Uri) -> bool {
    reserved_frame_origin(uri) && uri.path() == MATCHER_FRAME_PATH
}

fn address(uri: &Uri) -> Option<(&str, &str)> {
    if !protocol_address(uri) || uri.path() == MATCHER_FRAME_PATH {
        return None;
    }
    let (id, path) = uri.path().strip_prefix('/')?.split_once('/')?;
    if path.eq_ignore_ascii_case(COMMAND_FRAME_NAME)
        && (path != COMMAND_FRAME_NAME || !reserved_frame_origin(uri))
    {
        return None;
    }
    // Reject any alternative URL encoding instead of decoding filesystem paths.
    (packages::valid_id(id) && safe_path(path) && content_type(path).is_some())
        .then_some((id, path))
}

fn content_policy(id: &str, command_frame: bool) -> String {
    let assets = format!(
        "keyline-view://localhost/{id}/ http://keyline-view.localhost/{id}/ https://keyline-view.localhost/{id}/"
    );
    let bridge = if command_frame {
        " 'nonce-keyline-command-bridge'"
    } else {
        VIEW_APPEARANCE_HASH.as_str()
    };
    format!(
        "default-src 'none'; script-src 'wasm-unsafe-eval' {assets}{bridge}; style-src 'unsafe-inline' {assets}; \
         img-src data: blob: {assets}; font-src {assets}; connect-src 'none'; \
         object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; \
         sandbox allow-scripts; frame-ancestors tauri: http://tauri.localhost https://tauri.localhost http://127.0.0.1:1420"
    )
}

fn error_response(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body("无法加载扩展页面资源。".as_bytes().to_vec())
        .expect("static response headers")
}

fn with_host_view_appearance(id: &str, mut html: Vec<u8>) -> Vec<u8> {
    // A trailing style is parsed even after </html>. Preserve the original
    // doctype and markup, including scripts and styles supplied by the view.
    html.extend_from_slice(b"\n<style>\n");
    // Keep installed views on the host's design tokens. Bundled tokens remain
    // usable in standalone previews and older hosts.
    html.extend_from_slice(DESIGN_TOKENS.as_bytes());
    html.extend_from_slice(TEXT_SELECTION_STYLE.as_bytes());
    // Keep copyable output in already-installed bundles. Some of their
    // unprefixed user-select declarations have no effect in WKWebView.
    let existing_output = match id {
        "keyline.diff" => Some(".diff-table .cell"),
        "keyline.json-viewer" => Some("#tree-output"),
        "keyline.mole" => Some(".mole-uninstall-files code"),
        "keyline.snippets" => Some(".note-text"),
        "keyline.translation" => Some("#translation-output"),
        _ => None,
    };
    if let Some(selector) = existing_output {
        html.extend_from_slice(b"@layer keyline-text-selection { :where(");
        html.extend_from_slice(selector.as_bytes());
        html.extend_from_slice(b") { -webkit-user-select: text; user-select: text; } }");
    }
    html.extend_from_slice(b"\n</style><script>");
    html.extend_from_slice(VIEW_APPEARANCE_BRIDGE.as_bytes());
    html.extend_from_slice(b"</script>");
    html
}

pub(crate) fn serve(app: &AppHandle, label: &str, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    use crate::launcher::pinned;

    if request.method() != Method::GET
        || (!allowed_window(label) && !pinned::is_pinned_label(label))
    {
        return error_response(StatusCode::FORBIDDEN);
    }
    if matcher_frame_address(request.uri()) {
        if !allowed_window(label) {
            return error_response(StatusCode::FORBIDDEN);
        }
        return Response::builder()
            .header("Content-Type", "text/html; charset=utf-8")
            .header("X-Content-Type-Options", "nosniff")
            .header("Referrer-Policy", "no-referrer")
            .header("Cache-Control", "no-store")
            .body(include_bytes!("matcher_frame.html").to_vec())
            .expect("static matcher frame headers");
    }
    let Some((id, path)) = address(request.uri()) else {
        return error_response(StatusCode::NOT_FOUND);
    };
    if !allowed_window(label) && !pinned::allows_extension_label(app, label, id) {
        return error_response(StatusCode::FORBIDDEN);
    }
    let command_frame = path == COMMAND_FRAME_NAME;
    let mime = content_type(path).expect("validated asset type");
    let asset = (|| -> Result<Vec<u8>, String> {
        let store = app.state::<ExtensionStore>();
        let _guard = store.0.lock().map_err(friendly)?;
        if !enabled(&read_enablement(app)?, id) {
            return Err("扩展已停用。".into());
        }
        let directory = packages::custom_asset_directory(app, id)?;
        if command_frame {
            return Ok(include_bytes!("command_frame.html").to_vec());
        }
        let bytes = read_asset(&directory, path, MAX_FILE_BYTES)?;
        if mime == HTML_CONTENT_TYPE {
            return Ok(with_host_view_appearance(id, bytes));
        }
        Ok(bytes)
    })();

    match asset {
        Ok(bytes) => Response::builder()
            .header("Content-Type", mime)
            .header("Content-Security-Policy", content_policy(id, command_frame))
            .header("Access-Control-Allow-Origin", "null")
            .header("X-Content-Type-Options", "nosniff")
            .header("Referrer-Policy", "no-referrer")
            .header("Cache-Control", "no-store")
            .body(bytes)
            .expect("validated response headers"),
        Err(_) => error_response(StatusCode::NOT_FOUND),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supplies_current_tokens_and_selection_defaults_after_the_extension_document() {
        let original =
            b"<!doctype html><html lang=\"zh-CN\"><head></head><body>Plugin</body></html>";
        let rendered = with_host_view_appearance("keyline.test", original.to_vec());
        assert!(rendered.starts_with(original));
        let appended = std::str::from_utf8(&rendered[original.len()..]).unwrap();
        assert!(appended.starts_with("\n<style>\n"));
        assert!(appended.contains(DESIGN_TOKENS));
        assert!(appended.contains("[data-keyline-selectable]"));
        assert!(!appended.contains(".diff-table .cell"));
        assert!(appended.ends_with(&format!("<script>{VIEW_APPEARANCE_BRIDGE}</script>")));
        assert!(content_policy("keyline.test", false).contains(VIEW_APPEARANCE_HASH.as_str()));
        assert!(!content_policy("keyline.test", true).contains(VIEW_APPEARANCE_HASH.as_str()));
        for (id, selector) in [
            ("keyline.diff", ".diff-table .cell"),
            ("keyline.json-viewer", "#tree-output"),
            ("keyline.mole", ".mole-uninstall-files code"),
            ("keyline.snippets", ".note-text"),
            ("keyline.translation", "#translation-output"),
        ] {
            let page = String::from_utf8(with_host_view_appearance(id, original.to_vec())).unwrap();
            assert!(page.contains(&format!(":where({selector}) {{ -webkit-user-select: text")));
        }
    }

    #[test]
    fn accepts_web_command_libraries_without_growing_the_text_sandbox_limit() {
        let directory = tempfile::tempdir().unwrap();
        let script = "//".to_owned() + &"x".repeat(MAX_COMMAND_BYTES as usize);
        fs::write(directory.path().join("command.js"), &script).unwrap();
        assert!(read_command(directory.path(), "command.js", false).is_err());
        assert_eq!(
            read_command(directory.path(), "command.js", true).unwrap(),
            script
        );
        fs::write(
            directory.path().join("command.js"),
            vec![b'x'; MAX_MATCHER_BYTES as usize + 1],
        )
        .unwrap();
        assert!(read_command(directory.path(), "command.js", true).is_err());
    }

    #[test]
    fn protocol_accepts_only_bundle_asset_paths() {
        for prefix in ["keyline-view://localhost", "http://keyline-view.localhost"] {
            let url: Uri = format!("{prefix}/keyline.demo/assets/App.js")
                .parse()
                .unwrap();
            assert_eq!(address(&url), Some(("keyline.demo", "assets/App.js")));
        }
        for suffix in [
            "assets/../App.js",
            "assets/%2e%2e/App.js",
            "C:/App.js",
            "App.exe",
            "aux.js",
            "//App.js",
        ] {
            let url: Uri = format!("keyline-view://localhost/keyline.demo/{suffix}")
                .parse()
                .unwrap();
            assert_eq!(address(&url), None, "{suffix}");
        }
    }

    #[test]
    fn matcher_frame_is_a_reserved_exact_protocol_route() {
        for host in ["keyline-view://localhost", "https://keyline-view.localhost"] {
            let uri = format!("{host}{MATCHER_FRAME_PATH}").parse().unwrap();
            assert!(matcher_frame_address(&uri));
            assert_eq!(address(&uri), None);
        }
        for uri in [
            "keyline-view://localhost/__matcher__/runner.html?query=source",
            "keyline-view://localhost/__matcher__/%72unner.html",
            "keyline-view://localhost:2026/__matcher__/runner.html",
            "keyline-view://localhost/keyline.demo/__matcher__/runner.html",
            "keyline-view://example.com/__matcher__/runner.html",
        ] {
            assert!(!matcher_frame_address(&uri.parse().unwrap()), "{uri}");
        }
    }

    #[test]
    fn command_frame_is_reserved_to_the_exact_extension_route() {
        for host in ["keyline-view://localhost", "https://keyline-view.localhost"] {
            let uri = format!("{host}/keyline.demo/{COMMAND_FRAME_NAME}")
                .parse()
                .unwrap();
            assert_eq!(address(&uri), Some(("keyline.demo", COMMAND_FRAME_NAME)));
        }
        for uri in [
            "keyline-view://localhost/keyline.demo/__command__.HTML",
            "keyline-view://localhost/keyline.demo/%5F_command__.html",
            "keyline-view://localhost/keyline.demo/__command__.html?x=1",
            "keyline-view://localhost:2026/keyline.demo/__command__.html",
            "keyline-view://example.com/keyline.demo/__command__.html",
        ] {
            assert_eq!(address(&uri.parse().unwrap()), None, "{uri}");
        }
        assert!(!html_path(COMMAND_FRAME_NAME));
        assert!(content_policy("keyline.demo", true).contains("'nonce-keyline-command-bridge'"));
        assert!(!content_policy("keyline.demo", false).contains("'nonce-keyline-command-bridge'"));
    }

    #[test]
    fn stages_only_valid_assets_and_checks_the_entry_page() {
        let source = tempfile::tempdir().unwrap();
        let destination = tempfile::tempdir().unwrap();
        fs::write(source.path().join("index.html"), "<p>extension</p>").unwrap();
        fs::write(
            source.path().join("keyline-extension.json"),
            "private manifest",
        )
        .unwrap();
        assert!(stage_bundle(source.path(), destination.path(), "missing.html").is_err());
        let staged = stage_bundle(source.path(), destination.path(), "index.html").unwrap();
        assert!(!staged.path().join("keyline-extension.json").exists());
        assert!(bundle_name(
            staged.path().file_name().unwrap().to_str().unwrap()
        ));
        fs::write(source.path().join("forbidden.exe"), "other data").unwrap();
        assert!(stage_bundle(source.path(), destination.path(), "index.html").is_err());
    }

    #[test]
    fn allows_workspace_window_for_dual_use_custom_views() {
        assert!(allowed_window("launcher"));
        assert!(allowed_window("context"));
        assert!(allowed_window(crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL));
        assert!(!allowed_window("settings"));
        assert!(!allowed_window("extensions"));
    }
}
