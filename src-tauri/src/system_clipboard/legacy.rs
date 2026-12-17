use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Read},
    path::Path,
};

use serde::Deserialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{
    decode_png, image_fingerprint, Capture, ClipboardImage, ImageMetadata, MAX_ENTRIES,
    MAX_IMAGE_BYTES, MAX_PREFERENCES_BYTES,
};
use crate::records;

pub(super) const EXTENSION_ID: &str = records::CLIPBOARD_NAMESPACE;
const SOURCE: &str = "extension-keyline.clipboard-history.json";
const IMAGES: &str = "extension-keyline.clipboard-history.images";
const COMPLETE: &str = ".records-v2-migrated";
const MAX_LEGACY_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Deserialize)]
struct History {
    recording: bool,
    entries: Vec<Entry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: String,
    copied_at: u64,
    text: Option<String>,
    image: Option<LegacyImage>,
}

#[derive(Deserialize)]
struct LegacyImage {
    width: u32,
    height: u32,
    bytes: usize,
}

fn migrated_id(legacy_id: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(b"keyline.clipboard-history/legacy/");
    digest.update(legacy_id.as_bytes());
    let bytes = digest.finalize();
    let mut id = [0; 16];
    id.copy_from_slice(&bytes[..16]);
    id[6] = (id[6] & 0x0f) | 0x40;
    id[8] = (id[8] & 0x3f) | 0x80;
    Uuid::from_bytes(id).to_string()
}

fn image_capture(directory: &Path, id: &str, expected: LegacyImage) -> Result<Capture, String> {
    let valid_id = id
        .strip_prefix("image-")
        .is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()));
    let malformed = crate::i18n::tr(
        "旧版剪贴板图片的文件或尺寸无效。",
        "Legacy clipboard image file or dimensions are invalid.",
    );
    if !valid_id || expected.bytes > MAX_IMAGE_BYTES {
        return Err(malformed.into());
    }
    let folder = fs::symlink_metadata(directory).map_err(records::friendly)?;
    if !folder.is_dir() || records::is_link(&folder) {
        return Err(malformed.into());
    }
    let path = directory.join(format!("{id}.png"));
    let metadata = fs::symlink_metadata(&path).map_err(records::friendly)?;
    if !metadata.is_file()
        || records::is_link(&metadata)
        || metadata.len() != expected.bytes as u64
    {
        return Err(malformed.into());
    }
    let mut png = Vec::with_capacity(expected.bytes);
    File::open(path)
        .and_then(|file| file.take(expected.bytes as u64 + 1).read_to_end(&mut png))
        .map_err(records::friendly)?;
    let pixels = decode_png(&png).ok_or(malformed)?;
    let (width, height) = pixels.dimensions();
    if png.len() != expected.bytes || (width, height) != (expected.width, expected.height) {
        return Err(malformed.into());
    }
    Ok(Capture::image(ClipboardImage {
        fingerprint: image_fingerprint(width, height, pixels.as_raw()),
        metadata: ImageMetadata {
            width,
            height,
            bytes: png.len(),
        },
        png,
    }))
}

fn convert(directory: &Path, entry: Entry) -> Result<(records::Record, Option<Vec<u8>>), String> {
    let capture = match (entry.text, entry.image) {
        (Some(text), None) => Capture::text(text).ok_or(crate::i18n::tr(
            "旧版剪贴板文字无效。",
            "Legacy clipboard text is invalid.",
        ))?,
        (None, Some(image)) => image_capture(directory, &entry.id, image)?,
        _ => {
            return Err(crate::i18n::tr(
                "旧版剪贴板记录格式无效。",
                "Legacy clipboard record format is invalid.",
            )
            .into())
        }
    };
    Ok((
        records::Record {
            id: migrated_id(&entry.id),
            created_at: entry.copied_at,
            metadata: capture.metadata,
        },
        capture.png,
    ))
}

pub(super) fn migrate(
    app: &tauri::AppHandle,
    preferences: &mut BTreeMap<String, bool>,
) -> Result<(), String> {
    let root = records::data_path(app, "clipboard-history")?;
    match fs::symlink_metadata(&root) {
        Ok(info) if info.is_dir() && !records::is_link(&info) => {}
        Ok(_) => {
            return Err(crate::i18n::tr(
                "旧版剪贴板目录无效。",
                "Legacy clipboard directory is invalid.",
            )
            .into())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(records::friendly(error)),
    }
    let marker = root.join(COMPLETE);
    if marker.try_exists().map_err(records::friendly)? {
        return Ok(());
    }
    let source = root.join(SOURCE);
    if !source.try_exists().map_err(records::friendly)? {
        return Ok(());
    }
    let history: History = records::read_json(&source, MAX_LEGACY_BYTES).map_err(|_| {
        crate::i18n::tr(
            "无法读取旧版剪贴板索引。",
            "Could not read the legacy clipboard index.",
        )
    })?;
    if history.entries.len() > MAX_ENTRIES {
        return Err(crate::i18n::tr(
            "旧版剪贴板记录数量超出支持范围。",
            "Legacy clipboard history exceeds the supported entry limit.",
        )
        .into());
    }
    let images = root.join(IMAGES);
    for entry in history.entries {
        let (record, png) = convert(&images, entry)?;
        let attachments = png.as_deref().map(|bytes| [("png", bytes)]);
        records::import_record(
            app,
            EXTENSION_ID,
            record,
            attachments.as_ref().map_or(&[], |files| files.as_slice()),
        )?;
    }
    if !history.recording && !preferences.contains_key(EXTENSION_ID) {
        let mut migrated = preferences.clone();
        migrated.insert(EXTENSION_ID.to_owned(), false);
        records::save_json(
            &records::data_path(app, "clipboard-capture.json")?,
            &migrated,
            MAX_PREFERENCES_BYTES,
        )?;
        *preferences = migrated;
    }
    records::save_json(&marker, &true, 16)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_original_times_and_image_bytes_with_stable_record_ids() {
        let fixture = tempfile::tempdir().unwrap();
        let id = format!("image-{}", "f".repeat(64));
        let image = ClipboardImage::from_rgba(1, 1, &[255, 0, 0, 255]).unwrap();
        fs::write(fixture.path().join(format!("{id}.png")), &image.png).unwrap();
        let entry = Entry {
            id: id.clone(),
            copied_at: 1_700_000_000_123,
            text: None,
            image: Some(LegacyImage {
                width: 1,
                height: 1,
                bytes: image.png.len(),
            }),
        };
        let (record, png) = convert(fixture.path(), entry).unwrap();
        assert_eq!(record.created_at, 1_700_000_000_123);
        assert_eq!(record.id, migrated_id(&id));
        assert_eq!(Uuid::parse_str(&record.id).unwrap().get_version_num(), 4);
        assert_eq!(record.metadata["fingerprint"], image.fingerprint);
        assert_eq!(png.unwrap(), image.png);
    }

    #[test]
    fn rejects_malformed_legacy_image_filenames() {
        let fixture = tempfile::tempdir().unwrap();
        assert!(image_capture(
            fixture.path(),
            "../image.png",
            LegacyImage {
                width: 1,
                height: 1,
                bytes: 0,
            }
        )
        .is_err());
    }
}
