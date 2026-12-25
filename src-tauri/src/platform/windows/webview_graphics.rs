use std::sync::OnceLock;

use super::only_software_display_adapters;

// WebViews sharing a data directory must start with the same browser arguments.
// Keep Wry's default arguments when disabling GPU and software GL rendering.
const SOFTWARE_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required --disable-gpu --disable-software-rasterizer";
static SOFTWARE_RENDERING: OnceLock<bool> = OnceLock::new();

pub(crate) fn configure_webview_graphics<R: tauri::Runtime>(
    mut context: tauri::Context<R>,
) -> tauri::Context<R> {
    let windows = &mut context.config_mut().app.windows;
    // Preserve the configured render mode when any window specifies browser arguments.
    let use_software = windows
        .iter()
        .all(|window| window.additional_browser_args.is_none())
        && only_software_display_adapters();
    let _ = SOFTWARE_RENDERING.set(use_software);
    if use_software {
        for window in windows {
            window.additional_browser_args = Some(SOFTWARE_ARGS.to_owned());
        }
    }
    context
}

pub(crate) fn software_webview_arguments() -> Option<&'static str> {
    SOFTWARE_RENDERING
        .get()
        .copied()
        .unwrap_or(false)
        .then_some(SOFTWARE_ARGS)
}
