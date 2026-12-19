use std::sync::{Mutex, OnceLock};

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use windows_sys::Win32::{
    Foundation::{GlobalFree, HWND, POINT, RECT},
    Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, GetMonitorInfoW, GetPixel, MonitorFromPoint, ReleaseDC, SelectObject,
        BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, MONITORINFO,
        MONITOR_DEFAULTTONEAREST, SRCCOPY,
    },
    System::{
        DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData},
        Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
        Ole::CF_DIB,
    },
    UI::WindowsAndMessaging::{GetCursorPos, SetWindowPos, HWND_TOPMOST, SWP_SHOWWINDOW},
};

use crate::platform::{bgra_to_rgba_in_place, crop_rgba_to_png, encode_rgba_to_png, ScreenRect};

struct CapturedScreenFrame {
    overlay_hwnd: isize,
    width: u32,
    height: u32,
    scale: f64,
    rgba: Vec<u8>,
    backdrop_png_base64: String,
}

static CAPTURED_FRAME: OnceLock<Mutex<Option<CapturedScreenFrame>>> = OnceLock::new();

fn frame_store() -> &'static Mutex<Option<CapturedScreenFrame>> {
    CAPTURED_FRAME.get_or_init(|| Mutex::new(None))
}

/// Capture an arbitrary desktop screen rectangle (physical pixels) via Win32 GDI BitBlt.
pub(crate) fn capture_screen_rect_rgba(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err(crate::i18n::tr(
            "截屏区域尺寸无效。",
            "Invalid screenshot region dimensions.",
        )
        .into());
    }
    unsafe {
        let screen_dc = GetDC(std::ptr::null_mut());
        if screen_dc.is_null() {
            return Err(crate::i18n::tr(
                "无法获取 Windows 屏幕设备上下文 (GetDC)。",
                "Unable to acquire Windows screen device context (GetDC).",
            )
            .into());
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_null() {
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err(crate::i18n::tr(
                "无法创建 GDI 兼容内存上下文。",
                "Unable to create compatible GDI memory device context.",
            )
            .into());
        }
        let bitmap = CreateCompatibleBitmap(screen_dc, width as i32, height as i32);
        if bitmap.is_null() {
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err(crate::i18n::tr(
                "无法创建 GDI 兼容位图。",
                "Unable to create compatible GDI bitmap.",
            )
            .into());
        }
        let prev = SelectObject(mem_dc, bitmap);
        let blt_ok = BitBlt(
            mem_dc,
            0,
            0,
            width as i32,
            height as i32,
            screen_dc,
            x,
            y,
            SRCCOPY,
        );
        // GetDIBits requires a bitmap that is no longer selected into a DC.
        SelectObject(mem_dc, prev);
        let mut pixels = vec![0u8; (width as usize) * (height as usize) * 4];
        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            // Negative height requests a top-down DIB so row 0 is the top edge.
            biHeight: -(height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            biSizeImage: pixels.len() as u32,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
        };
        let scanlines = if blt_ok != 0 {
            GetDIBits(
                mem_dc,
                bitmap,
                0,
                height,
                pixels.as_mut_ptr().cast(),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };

        DeleteObject(bitmap);
        DeleteDC(mem_dc);
        ReleaseDC(std::ptr::null_mut(), screen_dc);

        if blt_ok == 0 || scanlines != height as i32 {
            return Err(crate::i18n::tr(
                "Windows GDI 截屏读取像素失败。",
                "Failed to read pixels from Windows GDI screenshot.",
            )
            .into());
        }
        bgra_to_rgba_in_place(&mut pixels);
        Ok(pixels)
    }
}

fn copy_rgba_to_clipboard_dib(
    owner: HWND,
    rgba: &[u8],
    width: u32,
    height: u32,
) -> Result<(), String> {
    if owner.is_null()
        || width == 0
        || height == 0
        || rgba.len() < (width as usize) * (height as usize) * 4
    {
        return Err(
            crate::i18n::tr("剪贴板图像数据无效。", "Invalid clipboard image data.").into(),
        );
    }
    let header_size = std::mem::size_of::<BITMAPINFOHEADER>();
    let row_bytes = (width as usize) * 4;
    let pixel_bytes = row_bytes * (height as usize);
    let total_bytes = header_size + pixel_bytes;

    unsafe {
        let hmem = GlobalAlloc(GMEM_MOVEABLE, total_bytes);
        if hmem.is_null() {
            return Err(crate::i18n::tr(
                "分配剪贴板 DIB 内存失败。",
                "Failed to allocate clipboard DIB memory.",
            )
            .into());
        }
        let ptr = GlobalLock(hmem) as *mut u8;
        if ptr.is_null() {
            GlobalFree(hmem);
            return Err(crate::i18n::tr(
                "锁定剪贴板 DIB 内存失败。",
                "Failed to lock clipboard DIB memory.",
            )
            .into());
        }
        let header = BITMAPINFOHEADER {
            biSize: header_size as u32,
            biWidth: width as i32,
            // Positive biHeight = standard bottom-up DIB for maximum Windows app compatibility.
            biHeight: height as i32,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            biSizeImage: pixel_bytes as u32,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
        };
        std::ptr::copy_nonoverlapping(
            (&header as *const BITMAPINFOHEADER).cast::<u8>(),
            ptr,
            header_size,
        );
        let dst = std::slice::from_raw_parts_mut(ptr.add(header_size), pixel_bytes);
        for y in 0..(height as usize) {
            let src_y = (height as usize) - 1 - y;
            let src_row = &rgba[src_y * row_bytes..(src_y + 1) * row_bytes];
            let dst_row = &mut dst[y * row_bytes..(y + 1) * row_bytes];
            for x in 0..(width as usize) {
                let i = x * 4;
                dst_row[i] = src_row[i + 2]; // B
                dst_row[i + 1] = src_row[i + 1]; // G
                dst_row[i + 2] = src_row[i]; // R
                dst_row[i + 3] = src_row[i + 3]; // A
            }
        }
        GlobalUnlock(hmem);

        // EmptyClipboard must transfer ownership to a real window. The crop runs
        // off the UI thread, so a short retry is safe if another reader is active.
        let opened = (0..4).any(|attempt| {
            if attempt > 0 {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            OpenClipboard(owner) != 0
        });
        if !opened {
            GlobalFree(hmem);
            return Err(crate::i18n::tr(
                "剪贴板暂时不可用，请重试。",
                "Clipboard unavailable. Try again.",
            )
            .into());
        }
        if EmptyClipboard() == 0 {
            CloseClipboard();
            GlobalFree(hmem);
            return Err(crate::i18n::tr(
                "无法清空剪贴板，请重试。",
                "Could not clear the clipboard. Try again.",
            )
            .into());
        }
        let placed = SetClipboardData(CF_DIB as u32, hmem);
        CloseClipboard();
        if placed.is_null() {
            GlobalFree(hmem);
            return Err(crate::i18n::tr(
                "写入 Windows 剪贴板图像失败。",
                "Failed to write image to Windows clipboard.",
            )
            .into());
        }
    }
    Ok(())
}

pub fn cursor_screen_rect() -> Option<ScreenRect> {
    unsafe {
        let mut pt = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut pt) == 0 {
            return None;
        }
        let hmon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
        if hmon.is_null() {
            return None;
        }
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            rcMonitor: RECT {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            },
            rcWork: RECT {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            },
            dwFlags: 0,
        };
        if GetMonitorInfoW(hmon, &mut info) == 0 {
            return None;
        }
        let phys_w = (info.rcMonitor.right - info.rcMonitor.left).max(1) as f64;
        let phys_h = (info.rcMonitor.bottom - info.rcMonitor.top).max(1) as f64;
        Some(ScreenRect {
            display_id: hmon as usize as u32,
            quartz_x: info.rcMonitor.left as f64,
            quartz_y: info.rcMonitor.top as f64,
            cocoa_x: info.rcMonitor.left as f64,
            cocoa_y: info.rcMonitor.top as f64,
            width: phys_w,
            height: phys_h,
            scale: 1.0,
        })
    }
}

pub fn capture_screenshot_display(rect: ScreenRect) -> bool {
    let width = rect.width.round().max(1.0) as u32;
    let height = rect.height.round().max(1.0) as u32;
    let Ok(rgba) = capture_screen_rect_rgba(
        rect.quartz_x.round() as i32,
        rect.quartz_y.round() as i32,
        width,
        height,
    ) else {
        return false;
    };
    let Ok(png_bytes) = encode_rgba_to_png(&rgba, width, height) else {
        return false;
    };
    let backdrop_png_base64 = BASE64_STANDARD.encode(&png_bytes);
    if let Ok(mut guard) = frame_store().lock() {
        *guard = Some(CapturedScreenFrame {
            overlay_hwnd: 0,
            width,
            height,
            scale: rect.scale.max(0.5),
            rgba,
            backdrop_png_base64,
        });
        true
    } else {
        false
    }
}

pub fn screenshot_backdrop_base64() -> Option<String> {
    frame_store()
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(|f| f.backdrop_png_base64.clone()))
}

pub fn present_screenshot_overlay(
    window: &tauri::WebviewWindow,
    rect: ScreenRect,
) -> tauri::Result<bool> {
    let hwnd = window.hwnd()?.0;
    let ok = unsafe {
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            rect.quartz_x.round() as i32,
            rect.quartz_y.round() as i32,
            rect.width.round().max(1.0) as i32,
            rect.height.round().max(1.0) as i32,
            SWP_SHOWWINDOW,
        )
    };
    if ok == 0 {
        return Ok(false);
    }
    // The overlay may have moved from a monitor with a different DPI.
    let scale = window.scale_factor()?.max(0.5);
    if let Ok(mut guard) = frame_store().lock() {
        if let Some(frame) = guard.as_mut() {
            frame.overlay_hwnd = hwnd as isize;
            frame.scale = scale;
        }
    }
    let _ = window.show();
    let _ = window.set_focus();
    Ok(true)
}

pub fn dismiss_screenshot_overlay(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let _ = window.hide();
    if let Ok(mut guard) = frame_store().lock() {
        guard.take();
    }
    Ok(())
}

pub fn crop_screenshot_png(
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    copy_to_clipboard: bool,
    need_bytes: bool,
) -> Result<Vec<u8>, String> {
    let guard = frame_store().lock().map_err(|_| {
        crate::i18n::tr("截屏缓冲区锁异常。", "Screenshot buffer lock poisoned.").to_owned()
    })?;
    let frame = guard.as_ref().ok_or_else(|| {
        crate::i18n::tr(
            "当前没有活动的 Windows 截屏会话。",
            "No active Windows screenshot session.",
        )
        .to_owned()
    })?;
    let scale = frame.scale.max(0.5);
    let px = (x * scale).round();
    let py = (y * scale).round();
    let pw = (w * scale).round();
    let ph = (h * scale).round();

    let (cropped_rgba, cw, ch, png_bytes) =
        crop_rgba_to_png(&frame.rgba, frame.width, frame.height, px, py, pw, ph)?;
    let owner = frame.overlay_hwnd as HWND;
    drop(guard);
    if copy_to_clipboard {
        copy_rgba_to_clipboard_dib(owner, &cropped_rgba, cw, ch)?;
    }
    if need_bytes {
        Ok(png_bytes)
    } else {
        Ok(Vec::new())
    }
}

pub(crate) fn sample_cursor_color_hex() -> Result<Option<String>, String> {
    unsafe {
        let mut pt = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut pt) == 0 {
            return Err(crate::i18n::tr(
                "无法读取当前鼠标坐标。",
                "Unable to read current cursor coordinates.",
            )
            .into());
        }
        let hdc = GetDC(std::ptr::null_mut());
        if hdc.is_null() {
            return Err(crate::i18n::tr(
                "无法访问 Windows 屏幕设备上下文。",
                "Unable to access Windows screen device context.",
            )
            .into());
        }
        let colorref = GetPixel(hdc, pt.x, pt.y);
        ReleaseDC(std::ptr::null_mut(), hdc);
        if colorref == u32::MAX {
            return Ok(None);
        }
        let r = (colorref & 0xFF) as u8;
        let g = ((colorref >> 8) & 0xFF) as u8;
        let b = ((colorref >> 16) & 0xFF) as u8;
        Ok(Some(format!("#{r:02X}{g:02X}{b:02X}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_clipboard_write_preserves_the_captured_frame() {
        // Use an absent owner so the test never opens or clears the real clipboard.
        *frame_store().lock().unwrap() = Some(CapturedScreenFrame {
            overlay_hwnd: 0,
            width: 1,
            height: 1,
            scale: 1.0,
            rgba: vec![12, 34, 56, 255],
            backdrop_png_base64: String::new(),
        });
        let result = crop_screenshot_png(0., 0., 1., 1., true, false);
        let retry = crop_screenshot_png(0., 0., 1., 1., false, true);
        frame_store().lock().unwrap().take();
        assert!(result.is_err());
        assert!(retry.unwrap().starts_with(b"\x89PNG\r\n\x1a\n"));
    }
}
