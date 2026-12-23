use std::{
    ffi::OsString,
    io::Cursor,
    os::windows::ffi::{OsStrExt, OsStringExt},
    path::PathBuf,
    ptr, slice,
    sync::OnceLock,
};

use image::{codecs::bmp::BmpDecoder, DynamicImage, ImageDecoder};

use windows_sys::Win32::{
    Foundation::{GlobalFree, HANDLE, HGLOBAL, POINT},
    Graphics::Gdi::{BITMAPV5HEADER, BI_BITFIELDS, BI_RGB},
    System::{
        DataExchange::{
            CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardSequenceNumber,
            IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
        },
        Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT},
        Ole::{CF_DIB, CF_DIBV5, CF_HDROP, CF_UNICODETEXT},
    },
    UI::Shell::{DragQueryFileW, DROPFILES, HDROP},
};

use super::{
    ClipboardImage, ClipboardRead, MAX_IMAGE_PIXELS, MAX_IMAGE_SOURCE_BYTES, MAX_TEXT_BYTES,
};

struct OpenBoard;

impl OpenBoard {
    fn acquire() -> Option<Self> {
        (unsafe { OpenClipboard(ptr::null_mut()) } != 0).then(|| Self)
    }

    fn data(&self, format: u32, limit: usize) -> Option<GlobalData<'_>> {
        let handle = unsafe { GetClipboardData(format) };
        if handle.is_null() {
            return None;
        }
        let size = unsafe { GlobalSize(handle) };
        if size == 0 || size > limit {
            return None;
        }
        let pointer = unsafe { GlobalLock(handle) }.cast::<u8>();
        if pointer.is_null() {
            return None;
        }
        // The HGLOBAL buffer remains valid and immutable while the clipboard is open.
        let bytes = unsafe { slice::from_raw_parts(pointer, size) };
        Some(GlobalData { handle, bytes })
    }
}

impl Drop for OpenBoard {
    fn drop(&mut self) {
        unsafe { CloseClipboard() };
    }
}

struct GlobalData<'a> {
    handle: HGLOBAL,
    bytes: &'a [u8],
}

impl Drop for GlobalData<'_> {
    fn drop(&mut self) {
        unsafe { GlobalUnlock(self.handle) };
    }
}

pub(super) fn sequence() -> Option<u64> {
    let result = unsafe { GetClipboardSequenceNumber() };
    (result != 0).then_some(u64::from(result))
}

fn format_id(name: &str) -> u32 {
    let name = name.encode_utf16().chain([0]).collect::<Vec<_>>();
    unsafe { RegisterClipboardFormatW(name.as_ptr()) }
}

fn available(format: u32) -> bool {
    format != 0 && unsafe { IsClipboardFormatAvailable(format) } != 0
}

fn allowed(board: &OpenBoard) -> bool {
    static PRIVATE_FORMATS: OnceLock<(u32, u32)> = OnceLock::new();
    let &(exclude, include) = PRIVATE_FORMATS.get_or_init(|| {
        (
            format_id("ExcludeClipboardContentFromMonitorProcessing"),
            format_id("CanIncludeInClipboardHistory"),
        )
    });
    if exclude == 0 || include == 0 || available(exclude) || available(u32::from(CF_HDROP)) {
        return false;
    }
    !available(include)
        || board
            .data(include, 1024)
            .is_some_and(|flag| flag.bytes.starts_with(&1_u32.to_le_bytes()))
}

fn open_checked(expected: u64) -> Result<OpenBoard, ClipboardRead> {
    let board = OpenBoard::acquire().ok_or(ClipboardRead::Retry)?;
    if sequence() != Some(expected) {
        return Err(ClipboardRead::Retry);
    }
    let permitted = allowed(&board);
    if sequence() != Some(expected) {
        return Err(ClipboardRead::Retry);
    }
    if !permitted {
        return Err(ClipboardRead::Skip);
    }
    Ok(board)
}

fn read_text(board: &OpenBoard, expected: u64) -> ClipboardRead {
    let format = u32::from(CF_UNICODETEXT);
    if !available(format) {
        return ClipboardRead::Skip;
    }
    let Some(text) = board.data(format, (MAX_TEXT_BYTES + 1) * 2 + 32) else {
        return ClipboardRead::Skip;
    };
    let mut units = Vec::new();
    for pair in text.bytes.chunks_exact(2) {
        let code = u16::from_le_bytes([pair[0], pair[1]]);
        if code == 0 {
            return if sequence() == Some(expected) {
                String::from_utf16(&units)
                    .ok()
                    .map_or(ClipboardRead::Skip, ClipboardRead::Text)
            } else {
                ClipboardRead::Retry
            };
        }
        units.push(code);
    }
    ClipboardRead::Skip
}

fn preserve_dib_alpha(data: &mut [u8]) {
    let header_size = std::mem::size_of::<BITMAPV5HEADER>();
    if data.len() < header_size
        || data[..4] != (header_size as u32).to_le_bytes()
        || data[14..16] != 32_u16.to_le_bytes()
        || data[16..20] != BI_RGB.to_le_bytes()
        || data[52..56] != 0xff00_0000_u32.to_le_bytes()
    {
        return;
    }
    // Chromium can advertise an alpha mask in a 32-bit BI_RGB header. Mark the
    // masks as explicit so the bitmap decoder preserves that channel.
    data[16..20].copy_from_slice(&BI_BITFIELDS.to_le_bytes());
    if data[40..52].iter().all(|&byte| byte == 0) {
        data[40..44].copy_from_slice(&0x00ff_0000_u32.to_le_bytes());
        data[44..48].copy_from_slice(&0x0000_ff00_u32.to_le_bytes());
        data[48..52].copy_from_slice(&0x0000_00ff_u32.to_le_bytes());
    }
}

fn decode_dib(mut bytes: Vec<u8>) -> Option<ClipboardImage> {
    preserve_dib_alpha(&mut bytes);
    let read_field = |offset| {
        bytes
            .get(offset..offset + 4)?
            .try_into()
            .ok()
            .map(u32::from_le_bytes)
    };
    let decoder = match (read_field(0), read_field(16)) {
        (Some(header_size @ (108 | 124)), Some(BI_BITFIELDS)) => {
            // V4/V5 headers already include their color masks. Give the decoder
            // the packed DIB's pixel offset so it does not skip a second mask table.
            const FILE_HEADER_SIZE: u32 = 14;
            let colors = read_field(32)?;
            let pixel_offset = header_size
                .checked_add(colors.checked_mul(4)?)?
                .checked_add(FILE_HEADER_SIZE)?;
            let file_size = u32::try_from(bytes.len())
                .ok()?
                .checked_add(FILE_HEADER_SIZE)?;
            if pixel_offset >= file_size {
                return None;
            }
            let mut file_header = [0; FILE_HEADER_SIZE as usize];
            file_header[..2].copy_from_slice(b"BM");
            file_header[2..6].copy_from_slice(&file_size.to_le_bytes());
            file_header[10..14].copy_from_slice(&pixel_offset.to_le_bytes());
            bytes.splice(..0, file_header);
            BmpDecoder::new(Cursor::new(bytes))
        }
        _ => BmpDecoder::new_without_file_header(Cursor::new(bytes)),
    }
    .ok()?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS {
        return None;
    }
    let pixels = DynamicImage::from_decoder(decoder).ok()?.into_rgba8();
    ClipboardImage::from_rgba(width, height, pixels.as_raw())
}

pub(super) fn read(expected: u64) -> ClipboardRead {
    let mut board = match open_checked(expected) {
        Ok(board) => board,
        Err(outcome) => return outcome,
    };
    static PNG_FORMAT: OnceLock<u32> = OnceLock::new();
    let png = *PNG_FORMAT.get_or_init(|| format_id("PNG"));
    for format in [png, u32::from(CF_DIBV5), u32::from(CF_DIB)] {
        if !available(format) {
            continue;
        }
        let bytes = board
            .data(format, MAX_IMAGE_SOURCE_BYTES)
            .map(|data| data.bytes.to_vec());
        // A delayed clipboard provider can advance the sequence as it renders.
        if sequence() != Some(expected) {
            return ClipboardRead::Retry;
        }
        let Some(bytes) = bytes else { continue };
        drop(board);
        let image = if format == png {
            ClipboardImage::from_png(&bytes)
        } else {
            decode_dib(bytes)
        };
        if let Some(image) = image {
            return if sequence() == Some(expected) {
                ClipboardRead::Image(image)
            } else {
                ClipboardRead::Retry
            };
        }
        board = match open_checked(expected) {
            Ok(board) => board,
            Err(outcome) => return outcome,
        };
    }
    read_text(&board, expected)
}

pub(super) fn read_plain_text(max_bytes: usize) -> Option<String> {
    let board = OpenBoard::acquire()?;
    if !allowed(&board) {
        return None;
    }
    let format = u32::from(CF_UNICODETEXT);
    if !available(format) {
        return None;
    }
    let data = board.data(
        format,
        (max_bytes + 1).saturating_mul(2).saturating_add(32),
    )?;
    let mut units = Vec::new();
    for pair in data.bytes.chunks_exact(2) {
        let code = u16::from_le_bytes([pair[0], pair[1]]);
        if code == 0 {
            break;
        }
        units.push(code);
    }
    let text = String::from_utf16(&units).ok()?;
    if text.is_empty() || text.len() > max_bytes || text.contains('\0') {
        return None;
    }
    Some(text)
}

pub(super) fn read_file_paths() -> Vec<PathBuf> {
    let format = u32::from(CF_HDROP);
    if !available(format) {
        return Vec::new();
    }
    let Some(_board) = OpenBoard::acquire() else {
        return Vec::new();
    };
    static EXCLUDE_FORMAT: OnceLock<u32> = OnceLock::new();
    let exclude = *EXCLUDE_FORMAT.get_or_init(|| {
        format_id("ExcludeClipboardContentFromMonitorProcessing")
    });
    if exclude != 0 && available(exclude) {
        return Vec::new();
    }
    let handle = unsafe { GetClipboardData(format) };
    if handle.is_null() {
        return Vec::new();
    }
    let hdrop = handle as HDROP;
    let count = unsafe { DragQueryFileW(hdrop, u32::MAX, ptr::null_mut(), 0) };
    if count == 0 {
        return Vec::new();
    }
    let mut paths = Vec::with_capacity((count as usize).min(64));
    for idx in 0..count.min(64) {
        let chars = unsafe { DragQueryFileW(hdrop, idx, ptr::null_mut(), 0) };
        if chars == 0 || chars > 32_768 {
            continue;
        }
        let mut buf = vec![0u16; chars as usize + 1];
        let written = unsafe { DragQueryFileW(hdrop, idx, buf.as_mut_ptr(), chars + 1) };
        if written > 0 {
            let path = PathBuf::from(OsString::from_wide(&buf[..written as usize]));
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
    }
    paths
}

pub(super) fn write_file_paths(paths: &[PathBuf]) -> Result<(), String> {
    let mut wide_list: Vec<u16> = Vec::new();
    let mut valid_count = 0usize;
    for path in paths {
        let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        if wide.is_empty() || wide.contains(&0) {
            continue;
        }
        wide_list.extend_from_slice(&wide);
        wide_list.push(0);
        valid_count += 1;
    }
    if valid_count == 0 {
        return Err(crate::i18n::tr("文件路径无效。", "Invalid file path.").into());
    }
    wide_list.push(0); // double-null terminator

    let header_size = std::mem::size_of::<DROPFILES>();
    let payload_bytes = wide_list.len().saturating_mul(std::mem::size_of::<u16>());
    let total_bytes = header_size.saturating_add(payload_bytes);

    let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, total_bytes) };
    if hmem.is_null() {
        return Err(
            crate::i18n::tr("无法分配剪贴板内存。", "Could not allocate clipboard memory.").into(),
        );
    }
    let locked = unsafe { GlobalLock(hmem) }.cast::<u8>();
    if locked.is_null() {
        unsafe { GlobalFree(hmem) };
        return Err(
            crate::i18n::tr("无法锁定剪贴板内存。", "Could not lock clipboard memory.").into(),
        );
    }
    let header = DROPFILES {
        pFiles: header_size as u32,
        pt: POINT { x: 0, y: 0 },
        fNC: 0,
        fWide: 1,
    };
    unsafe {
        ptr::copy_nonoverlapping(
            (&header as *const DROPFILES).cast::<u8>(),
            locked,
            header_size,
        );
        ptr::copy_nonoverlapping(
            wide_list.as_ptr().cast::<u8>(),
            locked.add(header_size),
            payload_bytes,
        );
        GlobalUnlock(hmem);
    }

    let Some(_board) = OpenBoard::acquire() else {
        unsafe { GlobalFree(hmem) };
        return Err(
            crate::i18n::tr("无法打开系统剪贴板。", "Could not open system clipboard.").into(),
        );
    };
    if unsafe { EmptyClipboard() } == 0 {
        unsafe { GlobalFree(hmem) };
        return Err(
            crate::i18n::tr("无法清空系统剪贴板。", "Could not clear system clipboard.").into(),
        );
    }
    let set = unsafe { SetClipboardData(u32::from(CF_HDROP), hmem as HANDLE) };
    if set.is_null() {
        unsafe { GlobalFree(hmem) };
        return Err(
            crate::i18n::tr("无法写入系统剪贴板。", "Could not write files to system clipboard.")
                .into(),
        );
    }
    Ok(())
}

pub(super) fn read_raw_video(_max_bytes: usize) -> Option<(Vec<u8>, String)> {
    None
}
