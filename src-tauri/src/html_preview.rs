use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use uuid::Uuid;

pub(crate) const PREVIEW_SCHEME: &str = "keyline-preview";

// The renderer checks the original file against 16 MiB. The registered
// document can also contain the file preview's inline link listener.
const MAX_ENTRY_BYTES: usize = 16 * 1024 * 1024 + 1024;
const MAX_TOTAL_BYTES: usize = 64 * 1024 * 1024;
const MAX_ENTRIES: usize = 32;
const ENTRY_TTL: Duration = Duration::from_secs(30 * 60);

const INTERACTIVE_HTML_PREVIEW_CSP: &str = concat!(
    "default-src 'none'; ",
    "sandbox allow-scripts allow-forms; ",
    "script-src 'unsafe-inline' 'unsafe-eval' https: data: blob:; ",
    "style-src 'unsafe-inline' https: data: blob:; ",
    "img-src https: data: blob:; ",
    "font-src https: data: blob:; ",
    "media-src https: data: blob:; ",
    "connect-src https: data: blob:; ",
    "worker-src blob: data:; ",
    "child-src blob: data:; ",
    "frame-src 'none'; ",
    "object-src 'none'; ",
    "base-uri 'none'; ",
    "form-action 'none'"
);

const STATIC_HTML_PREVIEW_CSP: &str = concat!(
    "default-src 'none'; ",
    "sandbox; ",
    "script-src 'none'; ",
    "style-src 'unsafe-inline' data:; ",
    "img-src data: blob:; ",
    "font-src data:; ",
    "media-src data: blob:; ",
    "connect-src 'none'; ",
    "frame-src 'none'; ",
    "object-src 'none'; ",
    "base-uri 'none'; ",
    "form-action 'none'"
);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum HtmlPreviewMode {
    Interactive,
    Static,
}

struct HtmlPreviewEntry {
    token: String,
    html: Vec<u8>,
    mode: HtmlPreviewMode,
    owner_window: String,
    last_used: Instant,
}

#[derive(Default)]
struct StoreInner {
    entries: VecDeque<HtmlPreviewEntry>,
    total_bytes: usize,
}

#[derive(Default)]
pub(crate) struct HtmlPreviewStore {
    inner: Mutex<StoreInner>,
}

impl HtmlPreviewStore {
    fn register_at(
        &self,
        owner_window: &str,
        html: Vec<u8>,
        mode: HtmlPreviewMode,
        now: Instant,
    ) -> Result<String, String> {
        if html.len() > MAX_ENTRY_BYTES {
            return Err(crate::i18n::tr(
                "HTML 预览内容超过 16 MiB 上限，请保存后使用外部浏览器查看。",
                "HTML preview content exceeds the 16 MiB limit. Save the file and open it in an external browser.",
            )
            .into());
        }
        let mut inner = self.inner.lock().map_err(|_| {
            crate::i18n::tr(
                "HTML 预览存储暂时不可用。",
                "HTML preview storage is temporarily unavailable.",
            )
            .to_owned()
        })?;
        Self::prune_expired(&mut inner, now);
        while inner.entries.len() >= MAX_ENTRIES
            || inner.total_bytes.saturating_add(html.len()) > MAX_TOTAL_BYTES
        {
            let Some(oldest) = inner.entries.pop_front() else {
                break;
            };
            inner.total_bytes = inner.total_bytes.saturating_sub(oldest.html.len());
        }
        let token = Uuid::new_v4().to_string();
        inner.total_bytes = inner.total_bytes.saturating_add(html.len());
        inner.entries.push_back(HtmlPreviewEntry {
            token: token.clone(),
            html,
            mode,
            owner_window: owner_window.to_owned(),
            last_used: now,
        });
        Ok(token)
    }

    fn get_at(
        &self,
        owner_window: &str,
        token: &str,
        now: Instant,
    ) -> Option<(Vec<u8>, HtmlPreviewMode)> {
        let mut inner = self.inner.lock().ok()?;
        Self::prune_expired(&mut inner, now);
        let pos = inner
            .entries
            .iter()
            .position(|entry| entry.token == token && entry.owner_window == owner_window)?;
        let mut entry = inner.entries.remove(pos)?;
        entry.last_used = now;
        let payload = (entry.html.clone(), entry.mode);
        inner.entries.push_back(entry);
        Some(payload)
    }

    fn release(&self, owner_window: &str, token: &str) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if let Some(pos) = inner
            .entries
            .iter()
            .position(|entry| entry.token == token && entry.owner_window == owner_window)
        {
            if let Some(removed) = inner.entries.remove(pos) {
                inner.total_bytes = inner.total_bytes.saturating_sub(removed.html.len());
            }
        }
    }

    fn prune_expired(inner: &mut StoreInner, now: Instant) {
        let mut idx = 0;
        while idx < inner.entries.len() {
            if now.saturating_duration_since(inner.entries[idx].last_used) >= ENTRY_TTL {
                if let Some(removed) = inner.entries.remove(idx) {
                    inner.total_bytes = inner.total_bytes.saturating_sub(removed.html.len());
                }
            } else {
                idx += 1;
            }
        }
    }
}

fn is_allowed_preview_window(label: &str) -> bool {
    matches!(
        label,
        "launcher"
            | "context"
            | crate::launcher::AGENT_WORKSPACE_WINDOW_LABEL
            | crate::launcher::DESKTOP_PET_WINDOW_LABEL
            | crate::launcher::DYNAMIC_ISLAND_WINDOW_LABEL
    ) || crate::launcher::pinned::is_pinned_tool_label(label)
}

fn csp_for_mode(mode: HtmlPreviewMode) -> &'static str {
    match mode {
        HtmlPreviewMode::Interactive => INTERACTIVE_HTML_PREVIEW_CSP,
        HtmlPreviewMode::Static => STATIC_HTML_PREVIEW_CSP,
    }
}

fn valid_preview_uri(uri: &tauri::http::Uri) -> bool {
    if uri.port_u16().is_some() {
        return false;
    }
    matches!(
        (uri.scheme_str(), uri.host()),
        (Some(PREVIEW_SCHEME), Some("localhost"))
            | (Some("http" | "https"), Some("keyline-preview.localhost"))
    )
}

fn valid_preview_token(token: &str) -> bool {
    token.len() == 36
        && token.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        && Uuid::parse_str(token).is_ok()
}

fn parse_preview_token(uri: &tauri::http::Uri) -> Option<&str> {
    let trimmed = uri.path().trim_start_matches('/');
    let mut parts = trimmed.split('/');
    let token = parts.next()?;
    let second = parts.next();
    if parts.next().is_some() {
        return None;
    }
    if let Some(tail) = second {
        if tail != "index.html" && !tail.is_empty() {
            return None;
        }
    }
    valid_preview_token(token).then_some(token)
}

fn empty_response(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_LENGTH, "0")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[tauri::command]
pub(crate) fn agent_html_preview_register(
    window: WebviewWindow,
    store: State<'_, HtmlPreviewStore>,
    html: String,
    mode: Option<HtmlPreviewMode>,
) -> Result<String, String> {
    if !is_allowed_preview_window(window.label()) {
        return Err(crate::i18n::tr(
            "当前窗口不支持 HTML 预览。",
            "HTML preview is not supported in this window.",
        )
        .into());
    }
    store.register_at(
        window.label(),
        html.into_bytes(),
        mode.unwrap_or(HtmlPreviewMode::Interactive),
        Instant::now(),
    )
}

#[tauri::command]
pub(crate) fn agent_html_preview_release(
    window: WebviewWindow,
    store: State<'_, HtmlPreviewStore>,
    token: String,
) -> Result<(), String> {
    if !is_allowed_preview_window(window.label()) {
        return Err(crate::i18n::tr(
            "当前窗口不支持 HTML 预览。",
            "HTML preview is not supported in this window.",
        )
        .into());
    }
    if !valid_preview_token(&token) {
        return Ok(());
    }
    store.release(window.label(), &token);
    Ok(())
}

pub(crate) fn serve_html_preview_protocol(
    app: &AppHandle,
    webview_label: &str,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    if !is_allowed_preview_window(webview_label) {
        return empty_response(StatusCode::FORBIDDEN);
    }
    let method = request.method();
    if *method != Method::GET && *method != Method::HEAD {
        return empty_response(StatusCode::METHOD_NOT_ALLOWED);
    }
    if !valid_preview_uri(request.uri()) {
        return empty_response(StatusCode::FORBIDDEN);
    }
    let Some(token) = parse_preview_token(request.uri()) else {
        return empty_response(StatusCode::BAD_REQUEST);
    };
    let Some((html, mode)) = app
        .state::<HtmlPreviewStore>()
        .get_at(webview_label, token, Instant::now())
    else {
        return empty_response(StatusCode::NOT_FOUND);
    };

    let content_len = html.len();
    let body = if *method == Method::HEAD {
        Vec::new()
    } else {
        html
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_LENGTH, content_len.to_string())
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::CONTENT_SECURITY_POLICY, csp_for_mode(mode))
        .body(body)
        .unwrap_or_else(|_| empty_response(StatusCode::INTERNAL_SERVER_ERROR))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_preview_uris_and_tokens() {
        let valid_token = Uuid::new_v4().to_string();
        let mac_uri: tauri::http::Uri = format!("keyline-preview://localhost/{valid_token}/index.html")
            .parse()
            .unwrap();
        let win_uri: tauri::http::Uri =
            format!("http://keyline-preview.localhost/{valid_token}/index.html")
                .parse()
                .unwrap();
        let win_https_uri: tauri::http::Uri =
            format!("https://keyline-preview.localhost/{valid_token}")
                .parse()
                .unwrap();

        assert!(valid_preview_uri(&mac_uri));
        assert!(valid_preview_uri(&win_uri));
        assert!(valid_preview_uri(&win_https_uri));
        assert_eq!(parse_preview_token(&mac_uri), Some(valid_token.as_str()));
        assert_eq!(parse_preview_token(&win_uri), Some(valid_token.as_str()));
        assert_eq!(parse_preview_token(&win_https_uri), Some(valid_token.as_str()));

        assert!(!valid_preview_uri(
            &format!("keyline-preview://evil.com/{valid_token}/index.html")
                .parse()
                .unwrap()
        ));
        assert!(!valid_preview_uri(
            &format!("keyline-preview://localhost:8080/{valid_token}/index.html")
                .parse()
                .unwrap()
        ));
        assert_eq!(
            parse_preview_token(
                &format!("keyline-preview://localhost/{valid_token}/other.js")
                    .parse()
                    .unwrap()
            ),
            None
        );
        assert_eq!(
            parse_preview_token(
                &"keyline-preview://localhost/../etc/passwd"
                    .parse()
                    .unwrap()
            ),
            None
        );
    }

    #[test]
    fn enforces_window_isolation_eviction_and_expiry() {
        let store = HtmlPreviewStore::default();
        let t0 = Instant::now();
        let token = store
            .register_at("agent-workspace", b"<h1>Hello</h1>".to_vec(), HtmlPreviewMode::Interactive, t0)
            .unwrap();

        assert_eq!(store.get_at("launcher", &token, t0), None);
        assert_eq!(
            store.get_at("agent-workspace", &token, t0),
            Some((b"<h1>Hello</h1>".to_vec(), HtmlPreviewMode::Interactive))
        );

        // Expired after TTL
        assert_eq!(
            store.get_at("agent-workspace", &token, t0 + ENTRY_TTL + Duration::from_secs(1)),
            None
        );

        // Release only removes for owner window
        let token2 = store
            .register_at("launcher", b"<p>Mail</p>".to_vec(), HtmlPreviewMode::Static, t0)
            .unwrap();
        store.release("agent-workspace", &token2);
        assert!(store.get_at("launcher", &token2, t0).is_some());
        store.release("launcher", &token2);
        assert_eq!(store.get_at("launcher", &token2, t0), None);

        // Oversized payload is rejected
        let oversized = vec![b'a'; MAX_ENTRY_BYTES + 1];
        assert!(store
            .register_at("agent-workspace", oversized, HtmlPreviewMode::Interactive, t0)
            .is_err());

        // Entry count cap evicts oldest entries
        let mut tokens = Vec::new();
        for i in 0..=MAX_ENTRIES {
            let tok = store
                .register_at("agent-workspace", format!("<p>{i}</p>").into_bytes(), HtmlPreviewMode::Interactive, t0)
                .unwrap();
            tokens.push(tok);
        }
        assert_eq!(store.get_at("agent-workspace", &tokens[0], t0), None);
        assert!(store.get_at("agent-workspace", tokens.last().unwrap(), t0).is_some());
    }

    #[test]
    fn preview_csp_enables_styles_and_sandboxed_scripts_without_app_privileges() {
        let interactive = csp_for_mode(HtmlPreviewMode::Interactive);
        assert!(interactive.contains("sandbox allow-scripts allow-forms"));
        assert!(!interactive.contains("allow-same-origin"));
        assert!(!interactive.contains("allow-top-navigation"));
        assert!(!interactive.contains("allow-popups"));
        assert!(interactive.contains("style-src 'unsafe-inline' https: data: blob:"));
        assert!(interactive.contains("script-src 'unsafe-inline' 'unsafe-eval' https: data: blob:"));
        assert!(interactive.contains("frame-src 'none'"));
        assert!(interactive.contains("object-src 'none'"));
        assert!(interactive.contains("base-uri 'none'"));
        assert!(interactive.contains("form-action 'none'"));
        assert!(!interactive.contains("ipc:"));
        assert!(!interactive.contains("keyline-artifact:"));
        assert!(!interactive.contains("http:"));

        let static_csp = csp_for_mode(HtmlPreviewMode::Static);
        assert!(static_csp.contains("sandbox;"));
        assert!(static_csp.contains("script-src 'none'"));
        assert!(static_csp.contains("style-src 'unsafe-inline' data:"));
        assert!(static_csp.contains("connect-src 'none'"));
        assert!(!static_csp.contains("https:"));
    }

    #[test]
    fn allows_expected_preview_windows_only() {
        assert!(is_allowed_preview_window("launcher"));
        assert!(is_allowed_preview_window("agent-workspace"));
        assert!(is_allowed_preview_window("desktop-pet"));
        assert!(is_allowed_preview_window("dynamic-island"));
        assert!(is_allowed_preview_window("context"));
        assert!(is_allowed_preview_window("pinned-tool-123"));
        assert!(!is_allowed_preview_window("settings"));
        assert!(!is_allowed_preview_window("screenshot"));
        assert!(!is_allowed_preview_window("pinned-shot-123"));
    }
}
