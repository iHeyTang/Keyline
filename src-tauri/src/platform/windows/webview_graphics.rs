use std::sync::OnceLock;

use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_DESC1, DXGI_ADAPTER_FLAG_SOFTWARE,
    DXGI_ERROR_NOT_FOUND,
};

// All windows that share the same WebView2 data directory need matching options.
// Retain Wry's defaults. Select the diagnostic mode at build time so the
// installed app gets the same treatment on all of its WebView2 windows.
const SOFTWARE_ARGS: &str = match env!("KEYLINE_QA_SHADER_MODE").as_bytes() {
    b"graphite-off" => "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required --disable-skia-graphite",
    b"software-gl-off" => "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required --disable-gpu --disable-software-rasterizer",
    _ => panic!("Unsupported KEYLINE_QA_SHADER_MODE"),
};
static SOFTWARE_RENDERING: OnceLock<bool> = OnceLock::new();

pub(crate) fn configure_webview_graphics<R: tauri::Runtime>(
    mut context: tauri::Context<R>,
) -> tauri::Context<R> {
    let windows = &mut context.config_mut().app.windows;
    // An explicit application configuration owns the render mode for all windows.
    let use_software = windows
        .iter()
        .all(|window| window.additional_browser_args.is_none())
        && only_software_display_adapters();
    let _ = SOFTWARE_RENDERING.set(use_software);
    if let Some(args) = software_webview_arguments() {
        for window in windows {
            window.additional_browser_args = Some(args.to_owned());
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

fn only_software_display_adapters() -> bool {
    let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
        return false;
    };
    let mut saw_display_adapter = false;
    for index in 0.. {
        let adapter = match unsafe { factory.EnumAdapters1(index) } {
            Ok(adapter) => adapter,
            Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => return saw_display_adapter,
            Err(_) => return false,
        };
        let Ok(description) = (unsafe { adapter.GetDesc1() }) else {
            return false;
        };
        if !software_display_adapter(&description) {
            return false;
        }
        saw_display_adapter = true;
    }
    false
}

fn software_display_adapter(adapter: &DXGI_ADAPTER_DESC1) -> bool {
    if adapter.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
        return true;
    }
    if adapter.VendorId != 0x1414 {
        return false;
    }
    if adapter.DeviceId == 0x008c {
        return true;
    }
    let name = String::from_utf16_lossy(&adapter.Description);
    // Hyper-V Video provides display output. A virtual render device, when
    // present, is a separate DXGI adapter and keeps acceleration enabled.
    name.trim_end_matches('\0') == "Microsoft Hyper-V Video"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basic_and_display_only_adapters_are_eligible() {
        let basic = DXGI_ADAPTER_DESC1 {
            VendorId: 0x1414,
            DeviceId: 0x008c,
            ..Default::default()
        };
        assert!(software_display_adapter(&basic));
        let mut display = DXGI_ADAPTER_DESC1 {
            VendorId: 0x1414,
            ..Default::default()
        };
        for (dst, src) in display
            .Description
            .iter_mut()
            .zip("Microsoft Hyper-V Video".encode_utf16())
        {
            *dst = src;
        }
        assert!(software_display_adapter(&display));
    }

    #[test]
    fn actual_and_unknown_render_adapters_keep_the_default() {
        for (vendor, device) in [(0x10de, 0x1234), (0x1414, 0x008d), (0, 0)] {
            let adapter = DXGI_ADAPTER_DESC1 {
                VendorId: vendor,
                DeviceId: device,
                ..Default::default()
            };
            assert!(!software_display_adapter(&adapter));
        }
    }
}
