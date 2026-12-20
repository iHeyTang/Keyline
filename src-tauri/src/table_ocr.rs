#[cfg(target_os = "macos")]
fn extract_boxes(bytes: &[u8], page: usize) -> Result<serde_json::Value, String> {
    use std::ffi::{c_char, CStr};
    extern "C" {
        fn keyline_table_ocr(bytes: *const u8, len: usize, page: usize) -> *mut c_char;
    }
    let ptr = unsafe { keyline_table_ocr(bytes.as_ptr(), bytes.len(), page) };
    if ptr.is_null() {
        return Err("无法识别图片，请检查格式或改用清晰截图。".into());
    }
    let result = unsafe {
        let parsed = serde_json::from_slice(CStr::from_ptr(ptr).to_bytes());
        libc::free(ptr.cast());
        parsed
    };
    result.map_err(|_| "无法解析识别结果。".to_owned())
}

#[cfg(not(target_os = "macos"))]
fn extract_boxes(_bytes: &[u8], _page: usize) -> Result<serde_json::Value, String> {
    Err("本机不支持图片表格识别，请粘贴表格或导入 XLSX。".into())
}

#[tauri::command]
pub async fn tool_table_ocr(base64: String, page: usize) -> Result<serde_json::Value, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};

    if base64.is_empty() || base64.len() > 16 * 1024 * 1024 || page > 20 {
        return Err("图片或页码超出支持范围。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = STANDARD
            .decode(base64)
            .map_err(|_| "图片数据无效。".to_string())?;
        extract_boxes(&bytes, page)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    #[test]
    fn ocr_rejects_invalid_image_and_page() {
        assert!(super::extract_boxes(b"bad image", 0).is_err());
        assert!(super::extract_boxes(b"bad pdf", 21).is_err());
    }
}
