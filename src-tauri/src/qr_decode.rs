use base64::{engine::general_purpose::STANDARD, Engine};

const MAX_QR_IMAGE_BYTES: usize = 16 * 1024 * 1024;

#[cfg(target_os = "macos")]
mod native {
    use std::ffi::{c_char, CStr};

    extern "C" {
        fn keyline_decode_qr_image(bytes: *const u8, len: usize) -> *mut c_char;
        fn free(ptr: *mut std::ffi::c_void);
    }

    pub fn decode_bytes(bytes: &[u8]) -> Result<Vec<String>, String> {
        let ptr = unsafe { keyline_decode_qr_image(bytes.as_ptr(), bytes.len()) };
        if ptr.is_null() {
            return Err(crate::i18n::tr(
                "无法解析该图片文件，请确认图片格式正确。",
                "Unable to decode this image file. Please verify the image format.",
            )
            .into());
        }
        let json_str = unsafe {
            let text = CStr::from_ptr(ptr).to_string_lossy().into_owned();
            free(ptr.cast());
            text
        };
        serde_json::from_str::<Vec<String>>(&json_str).map_err(|_| {
            crate::i18n::tr("解析二维码结果失败。", "Failed to parse QR code results.").into()
        })
    }
}

#[cfg(not(target_os = "macos"))]
mod native {
    pub fn decode_bytes(_bytes: &[u8]) -> Result<Vec<String>, String> {
        Err(crate::i18n::tr(
            "当前系统暂不支持本地图片二维码解码。",
            "Local image QR code decoding is not supported on this platform yet.",
        )
        .into())
    }
}

#[tauri::command]
pub async fn decode_qr_image(base64: String) -> Result<Vec<String>, String> {
    let clean = base64
        .trim()
        .split_once(",")
        .map(|(_, data)| data)
        .unwrap_or(base64.trim());
    let bytes = STANDARD.decode(clean).map_err(|_| {
        crate::i18n::tr(
            "图片数据无效，无法解码。",
            "Invalid image data; unable to decode.",
        )
        .to_owned()
    })?;
    if bytes.is_empty() || bytes.len() > MAX_QR_IMAGE_BYTES {
        return Err(crate::i18n::tr(
            "图片大小超出限制（最大 16 MiB）。",
            "Image size exceeds the 16 MiB limit.",
        )
        .into());
    }
    tauri::async_runtime::spawn_blocking(move || native::decode_bytes(&bytes))
        .await
        .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_image_bytes_cleanly() {
        assert!(native::decode_bytes(b"not-an-image").is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn blank_png_returns_empty_qr_list() {
        let mut png = Vec::new();
        let mut encoder = png::Encoder::new(&mut png, 16, 16);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&vec![255u8; 16 * 16 * 4])
            .unwrap();
        let decoded = native::decode_bytes(&png).unwrap();
        assert!(decoded.is_empty());
    }
}
