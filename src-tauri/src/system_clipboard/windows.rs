use std::{io::Cursor, ptr, slice, sync::OnceLock};

use image::{codecs::bmp::BmpDecoder, DynamicImage, ImageDecoder};

use windows_sys::Win32::{
    Foundation::HGLOBAL,
    Graphics::Gdi::{BITMAPV5HEADER, BI_BITFIELDS, BI_RGB},
    System::{
        DataExchange::{
            CloseClipboard, GetClipboardData, GetClipboardSequenceNumber,
            IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW,
        },
        Memory::{GlobalLock, GlobalSize, GlobalUnlock},
        Ole::{CF_DIB, CF_DIBV5, CF_HDROP, CF_UNICODETEXT},
    },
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

pub(super) fn frontmost_app_identity() -> Option<(Option<String>, Option<String>)> {
    None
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
