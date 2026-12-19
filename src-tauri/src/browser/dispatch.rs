//! Route an existing desktop Quick Dispatch hold to the visible native webview.
//! Never hit-test on the event tap or ask the website to handle a context menu.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::AppHandle;

static VISIBLE: AtomicBool = AtomicBool::new(false);
static BYPASS: AtomicBool = AtomicBool::new(false);
static BOOKMARKED: AtomicBool = AtomicBool::new(false);

pub(super) fn sync(visible: bool, disabled: bool, bookmarked: bool) {
    BYPASS.store(disabled, Ordering::Relaxed);
    BOOKMARKED.store(bookmarked, Ordering::Relaxed);
    VISIBLE.store(visible, Ordering::Release);
}

pub(crate) fn disabled() -> bool {
    BYPASS.load(Ordering::Relaxed)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Target {
    #[serde(skip)]
    tab_id: String,
    #[serde(skip_serializing)]
    url: String,
    kind: String,
    #[serde(default, skip_serializing)]
    selection: String,
    #[serde(default, skip_serializing)]
    element: Option<Value>,
    #[serde(default, skip_serializing)]
    image: Option<Value>,
    #[serde(default)]
    can_reference_element: bool,
    #[serde(default)]
    bookmarked: bool,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Action {
    Element,
    Capture,
    Quote,
    Image,
    Bookmark,
    Disable,
}

impl Target {
    // The context window only chooses an action. The original native hit,
    // never a renderer-supplied tab ID or URL, determines its destination.
    pub(crate) fn message(&self, action: Action) -> Option<Value> {
        let mut msg = json!({ "tabId": self.tab_id, "url": self.url, "action": action });
        match action {
            Action::Element => msg["element"] = self.element.clone()?,
            Action::Image => msg["image"] = self.image.clone()?,
            Action::Quote if !self.selection.is_empty() => msg["selection"] = json!(self.selection),
            _ => {}
        }
        Some(msg)
    }
}

#[cfg(target_os = "macos")]
fn hit(app: &AppHandle, x: f64, y: f64) -> Option<(String, f64, f64)> {
    use std::ffi::{c_char, CStr};
    extern "C" {
        fn keyline_browser_hit(
            x: f64,
            y: f64,
            tab: *mut c_char,
            len: usize,
            u: *mut f64,
            v: *mut f64,
        ) -> bool;
    }
    let (tx, rx) = crossbeam_channel::bounded(1);
    app.run_on_main_thread(move || {
        let mut tab = [0 as c_char; 128];
        let (mut u, mut v) = (0., 0.);
        let result = unsafe {
            keyline_browser_hit(x, y, tab.as_mut_ptr(), tab.len(), &mut u, &mut v).then(|| {
                (
                    CStr::from_ptr(tab.as_ptr()).to_string_lossy().into_owned(),
                    u,
                    v,
                )
            })
        };
        let _ = tx.try_send(result);
    })
    .ok()?;
    rx.recv_timeout(std::time::Duration::from_millis(120))
        .ok()?
}

#[cfg(target_os = "windows")]
use crate::platform::webview_browser::dispatch_hit as hit;

#[cfg(any(target_os = "windows", target_os = "macos"))]
pub(crate) fn capture(app: &AppHandle, x: f64, y: f64) -> Option<crate::context::ContextSnapshot> {
    if !VISIBLE.load(Ordering::Acquire) || disabled() {
        return None;
    }
    let (tab_id, u, v) = hit(app, x, y)?;
    let script = format!("{}({u},{v})", include_str!("dispatch-target.js"));
    // A busy webpage must not tie up the desktop-wide gesture worker.
    let reply =
        super::tab_eval_with_timeout(app, &tab_id, &script, std::time::Duration::from_millis(350))
            .ok()?;
    let mut target: Target = serde_json::from_value(reply.get("result")?.clone()).ok()?;
    super::is_url_safe(&target.url).ok()?;
    target.tab_id = tab_id;
    target.can_reference_element = target.element.is_some();
    target.bookmarked = BOOKMARKED.load(Ordering::Relaxed);
    Some(crate::context::ContextSnapshot {
        app_name: "Keyline".into(),
        region: "browser".into(),
        selected_text: (!target.selection.is_empty()).then(|| target.selection.clone()),
        browser: Some(target),
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_menu_only_receives_action_hints_and_cannot_retarget_an_action() {
        let mut target: Target = serde_json::from_value(json!({
            "tabId":"spoof", "url":"https://example.test/?private=yes", "kind":"canvas",
            "selection":"selected", "canReferenceElement":false
        }))
        .unwrap();
        assert!(target.tab_id.is_empty());
        target.tab_id = "native-id".into();
        assert_eq!(
            serde_json::to_value(&target).unwrap(),
            json!({
                "kind":"canvas", "canReferenceElement":false, "bookmarked":false
            })
        );
        assert!(target.message(Action::Image).is_none());
        assert!(target.message(Action::Element).is_none());
        let request = target.message(Action::Quote).unwrap();
        assert_eq!(request["tabId"], "native-id");
        assert_eq!(request["selection"], "selected");
        assert!(target
            .message(Action::Capture)
            .unwrap()
            .get("selection")
            .is_none());
        assert!(serde_json::from_value::<Action>(json!("eval")).is_err());
    }
}
