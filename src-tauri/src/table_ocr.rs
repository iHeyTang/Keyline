#[cfg(any(target_os = "macos", test))]
use serde::Deserialize;
use serde::Serialize;

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Deserialize)]
struct OcrBox {
    text: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct QuickOcrResult {
    pub supported: bool,
    pub text: String,
}

#[cfg(any(target_os = "macos", test))]
fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF
            | 0x3400..=0x4DBF
            | 0x3000..=0x303F
            | 0x3040..=0x30FF
            | 0xAC00..=0xD7AF
            | 0xFF00..=0xFFEF
    )
}

/// Reconstructs clean reading-order text from Vision OCR boxes (bottom-left origin,
/// where larger `y` is higher on the page). Groups horizontally adjacent boxes onto
/// the same line and inserts blank lines for clear paragraph breaks.
#[cfg(any(target_os = "macos", test))]
fn reconstruct_ocr_text(raw_boxes: &[OcrBox]) -> String {
    let mut boxes: Vec<&OcrBox> = raw_boxes
        .iter()
        .filter(|b| !b.text.trim().is_empty() && b.height.is_finite() && b.y.is_finite() && b.x.is_finite())
        .collect();
    if boxes.is_empty() {
        return String::new();
    }

    // Sort top-to-bottom (descending visual center Y), then left-to-right.
    boxes.sort_by(|a, b| {
        let ay = a.y + a.height * 0.5;
        let by = b.y + b.height * 0.5;
        by.partial_cmp(&ay)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal))
    });

    struct LineGroup<'a> {
        items: Vec<&'a OcrBox>,
        mid_y: f64,
        top_y: f64,
        bottom_y: f64,
        avg_height: f64,
    }

    let mut lines: Vec<LineGroup<'_>> = Vec::new();
    for item in boxes {
        let item_mid = item.y + item.height * 0.5;
        let item_top = item.y + item.height;
        let item_bottom = item.y;
        let mut placed = false;
        if let Some(last) = lines.last_mut() {
            let tol = last.avg_height.min(item.height).max(4.0) * 0.55;
            if (last.mid_y - item_mid).abs() <= tol {
                let n = last.items.len() as f64;
                last.mid_y = (last.mid_y * n + item_mid) / (n + 1.0);
                last.avg_height = (last.avg_height * n + item.height) / (n + 1.0);
                if item_top > last.top_y {
                    last.top_y = item_top;
                }
                if item_bottom < last.bottom_y {
                    last.bottom_y = item_bottom;
                }
                last.items.push(item);
                placed = true;
            }
        }
        if !placed {
            lines.push(LineGroup {
                items: vec![item],
                mid_y: item_mid,
                top_y: item_top,
                bottom_y: item_bottom,
                avg_height: item.height.max(1.0),
            });
        }
    }

    let mut rendered_lines: Vec<(String, f64, f64, f64)> = Vec::with_capacity(lines.len());
    for mut line in lines {
        line.items
            .sort_by(|a, b| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal));
        let mut buf = String::new();
        let mut prev_right: Option<f64> = None;
        for seg in line.items {
            let chunk = seg.text.trim();
            if chunk.is_empty() {
                continue;
            }
            if !buf.is_empty() {
                let gap = prev_right.map(|r| seg.x - r).unwrap_or(0.0);
                if gap > line.avg_height * 2.2 {
                    buf.push_str("  ");
                } else {
                    let prev_cjk = buf.chars().last().map(is_cjk_char).unwrap_or(false);
                    let next_cjk = chunk.chars().next().map(is_cjk_char).unwrap_or(false);
                    if !(prev_cjk && next_cjk) {
                        buf.push(' ');
                    }
                }
            }
            buf.push_str(chunk);
            prev_right = Some(seg.x + seg.width.max(0.0));
        }
        if !buf.is_empty() {
            rendered_lines.push((buf, line.top_y, line.bottom_y, line.avg_height));
        }
    }

    let mut out = String::new();
    for (idx, (text, top_y, _bottom_y, height)) in rendered_lines.iter().enumerate() {
        if idx > 0 {
            let (_, _, prev_bottom, prev_height) = &rendered_lines[idx - 1];
            let avg_h = (prev_height + height) * 0.5;
            let vertical_gap = prev_bottom - top_y;
            if vertical_gap > avg_h * 0.95 {
                out.push_str("\n\n");
            } else {
                out.push('\n');
            }
        }
        out.push_str(text);
    }
    out
}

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

#[cfg(target_os = "macos")]
fn extract_quick_text(bytes: &[u8]) -> Result<QuickOcrResult, String> {
    use std::ffi::{c_char, CStr};
    extern "C" {
        fn keyline_quick_ocr(bytes: *const u8, len: usize) -> *mut c_char;
    }
    let ptr = unsafe { keyline_quick_ocr(bytes.as_ptr(), bytes.len()) };
    if ptr.is_null() {
        return Ok(QuickOcrResult {
            supported: true,
            text: String::new(),
        });
    }
    let parsed: Result<Vec<OcrBox>, _> = unsafe {
        let res = serde_json::from_slice(CStr::from_ptr(ptr).to_bytes());
        libc::free(ptr.cast());
        res
    };
    let boxes = parsed.map_err(|_| "无法解析本机识别结果。".to_owned())?;
    Ok(QuickOcrResult {
        supported: true,
        text: reconstruct_ocr_text(&boxes),
    })
}

#[cfg(not(target_os = "macos"))]
fn extract_quick_text(_bytes: &[u8]) -> Result<QuickOcrResult, String> {
    Ok(QuickOcrResult {
        supported: false,
        text: String::new(),
    })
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

#[tauri::command]
pub async fn quick_ocr_image(
    window: tauri::WebviewWindow,
    base64: Option<String>,
    context_id: Option<String>,
) -> Result<QuickOcrResult, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};

    const MAX_QUICK_OCR_IMAGES: usize = 4;
    const MAX_QUICK_OCR_IMAGE_BYTES: usize = 12 * 1024 * 1024;

    let mut image_blobs: Vec<Vec<u8>> = Vec::new();
    if let Some(raw_b64) = base64.filter(|s| !s.trim().is_empty()) {
        if raw_b64.len() > 16 * 1024 * 1024 {
            return Err("图片超出支持范围。".into());
        }
        let bytes = STANDARD
            .decode(raw_b64.trim())
            .map_err(|_| "图片数据无效。".to_string())?;
        image_blobs.push(bytes);
    } else if let Some(ctx_id) = context_id.filter(|s| !s.trim().is_empty()) {
        if let Some(snapshot) = crate::launcher::active_context_for_id(&window, ctx_id.trim()) {
            if let Some(img) = snapshot.selected_image.as_ref() {
                if !img.bytes.is_empty() && img.bytes.len() <= MAX_QUICK_OCR_IMAGE_BYTES {
                    image_blobs.push(img.bytes.to_vec());
                }
            }
            for file in &snapshot.selected_files {
                if image_blobs.len() >= MAX_QUICK_OCR_IMAGES {
                    break;
                }
                if matches!(
                    file.mime.as_str(),
                    "image/png" | "image/jpeg" | "image/webp" | "image/gif"
                ) {
                    if let Ok(bytes) = file.read(MAX_QUICK_OCR_IMAGE_BYTES) {
                        if !bytes.is_empty() {
                            image_blobs.push(bytes);
                        }
                    }
                }
            }
        }
    }

    if image_blobs.is_empty() {
        return Ok(QuickOcrResult {
            supported: cfg!(target_os = "macos"),
            text: String::new(),
        });
    }

    tauri::async_runtime::spawn_blocking(move || {
        let mut sections: Vec<String> = Vec::new();
        let mut supported = false;
        for blob in image_blobs {
            let res = extract_quick_text(&blob)?;
            supported = res.supported;
            if !supported {
                return Ok(QuickOcrResult {
                    supported: false,
                    text: String::new(),
                });
            }
            let trimmed = res.text.trim();
            if !trimmed.is_empty() {
                sections.push(trimmed.to_owned());
            }
        }
        Ok(QuickOcrResult {
            supported,
            text: sections.join("\n\n"),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::{reconstruct_ocr_text, OcrBox};

    #[test]
    fn ocr_rejects_invalid_image_and_page() {
        assert!(super::extract_boxes(b"bad image", 0).is_err());
        assert!(super::extract_boxes(b"bad pdf", 21).is_err());
    }

    #[test]
    fn reconstructs_reading_order_same_line_and_paragraph_breaks() {
        // Vision coordinates: higher y is closer to the top of the image.
        let boxes = vec![
            OcrBox { text: "world".into(), x: 90.0, y: 200.0, width: 50.0, height: 20.0 },
            OcrBox { text: "Hello".into(), x: 20.0, y: 202.0, width: 55.0, height: 20.0 },
            OcrBox { text: "第二行".into(), x: 20.0, y: 174.0, width: 60.0, height: 20.0 },
            OcrBox { text: "内容".into(), x: 84.0, y: 174.0, width: 40.0, height: 20.0 },
            OcrBox { text: "新段落".into(), x: 20.0, y: 110.0, width: 60.0, height: 20.0 },
        ];
        assert_eq!(
            reconstruct_ocr_text(&boxes),
            "Hello world\n第二行内容\n\n新段落"
        );
    }

    #[test]
    fn quick_ocr_invalid_bytes_returns_empty_without_crashing() {
        let res = super::extract_quick_text(b"not-a-valid-image").expect("should not panic");
        assert!(res.text.is_empty());
    }
}
