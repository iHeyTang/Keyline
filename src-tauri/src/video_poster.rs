use std::{
    collections::VecDeque,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

const MAX_POSTER_DIMENSION: i32 = 960;
const FAILED_CACHE_CAPACITY: usize = 128;

static FAILED_KEYS: OnceLock<Mutex<VecDeque<String>>> = OnceLock::new();

fn failed_keys() -> &'static Mutex<VecDeque<String>> {
    FAILED_KEYS.get_or_init(|| Mutex::new(VecDeque::with_capacity(FAILED_CACHE_CAPACITY)))
}

fn is_known_failed(key: &str) -> bool {
    failed_keys()
        .lock()
        .map(|cache| cache.iter().any(|item| item == key))
        .unwrap_or(false)
}

fn remember_failed(key: &str) {
    if let Ok(mut cache) = failed_keys().lock() {
        if cache.iter().any(|item| item == key) {
            return;
        }
        cache.push_back(key.to_owned());
        while cache.len() > FAILED_CACHE_CAPACITY {
            cache.pop_front();
        }
    }
}

fn valid_cache_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 96
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub(crate) fn infer_video_extension(video_path: &Path, mime_type: &str) -> &'static str {
    if let Some(ext) = video_path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
    {
        match ext.as_str() {
            "mp4" => return "mp4",
            "m4v" => return "m4v",
            "mov" => return "mov",
            "webm" => return "webm",
            "ogv" => return "ogv",
            _ => {}
        }
    }
    match mime_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "video/quicktime" => "mov",
        "video/x-m4v" => "m4v",
        "video/webm" => "webm",
        "video/ogg" => "ogv",
        _ => "mp4",
    }
}

#[cfg(target_os = "macos")]
mod native {
    use std::{
        ffi::{c_char, c_int, c_void, CString},
        fs,
        os::unix::ffi::OsStrExt,
        path::{Path, PathBuf},
    };

    extern "C" {
        fn keyline_extract_video_poster_jpeg(
            video_path: *const c_char,
            max_dimension: c_int,
            out_len: *mut usize,
        ) -> *mut u8;
        fn free(ptr: *mut c_void);
    }

    struct TempProbeLink(PathBuf);

    impl Drop for TempProbeLink {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }

    pub fn extract_jpeg(
        cache_dir: &Path,
        video_path: &Path,
        ext: &str,
        max_dimension: i32,
    ) -> Option<Vec<u8>> {
        // AVFoundation does not support WebM / OGV natively; short-circuit fast.
        if matches!(ext, "webm" | "ogv") {
            return None;
        }
        // AVURLAsset infers container format from the path extension.
        // Keyline artifact blobs are stored extensionless (`artifacts/<uuid>`),
        // so attach a zero-copy temporary symlink with the expected extension.
        let has_known_ext = video_path
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "mp4" | "m4v" | "mov"));

        let mut _guard: Option<TempProbeLink> = None;
        let probe_path = if has_known_ext {
            video_path.to_path_buf()
        } else {
            let link_path = cache_dir.join(format!(".probe-{}.{ext}", uuid::Uuid::new_v4()));
            std::os::unix::fs::symlink(video_path, &link_path).ok()?;
            _guard = Some(TempProbeLink(link_path.clone()));
            link_path
        };

        let c_path = CString::new(probe_path.as_os_str().as_bytes()).ok()?;
        let mut out_len: usize = 0;
        let ptr = unsafe {
            keyline_extract_video_poster_jpeg(c_path.as_ptr(), max_dimension as c_int, &mut out_len)
        };
        if ptr.is_null() || out_len == 0 {
            if !ptr.is_null() {
                unsafe { free(ptr.cast()) };
            }
            return None;
        }
        let bytes = unsafe {
            let slice = std::slice::from_raw_parts(ptr, out_len);
            let vec = slice.to_vec();
            free(ptr.cast());
            vec
        };
        Some(bytes)
    }
}

#[cfg(not(target_os = "macos"))]
mod native {
    use std::path::Path;

    pub fn extract_jpeg(
        _cache_dir: &Path,
        _video_path: &Path,
        _ext: &str,
        _max_dimension: i32,
    ) -> Option<Vec<u8>> {
        None
    }
}

fn ensure_cache_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|_| {
        crate::i18n::tr(
            "无法创建视频封面缓存目录。",
            "Unable to create the video poster cache directory.",
        )
        .to_owned()
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn write_poster_atomically(cache_dir: &Path, final_path: &Path, jpeg_bytes: &[u8]) -> Option<PathBuf> {
    let tmp_path = cache_dir.join(format!(".tmp-{}.jpg", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp_path).ok()?;
    if file.write_all(jpeg_bytes).is_err() || file.flush().is_err() {
        drop(file);
        let _ = fs::remove_file(&tmp_path);
        return None;
    }
    drop(file);
    match fs::rename(&tmp_path, final_path) {
        Ok(()) => Some(final_path.to_path_buf()),
        Err(_) => {
            let _ = fs::remove_file(&tmp_path);
            final_path
                .metadata()
                .ok()
                .filter(|m| m.is_file() && m.len() > 0)
                .map(|_| final_path.to_path_buf())
        }
    }
}

/// Ensures a JPEG cover image exists on disk for the given local video file and returns its path.
/// Uses an on-disk cache (`<cache_dir>/<cache_key>.jpg`) and an in-memory negative cache for
/// unsupported formats (e.g. WebM on macOS) so repeated UI renders stay instantaneous.
pub(crate) fn ensure_video_poster_file(
    cache_dir: &Path,
    cache_key: &str,
    video_path: &Path,
    mime_type: &str,
) -> Option<PathBuf> {
    if !valid_cache_key(cache_key) || !video_path.is_file() {
        return None;
    }
    let final_path = cache_dir.join(format!("{cache_key}.jpg"));
    if final_path
        .metadata()
        .ok()
        .is_some_and(|meta| meta.is_file() && meta.len() > 0)
    {
        return Some(final_path);
    }
    if is_known_failed(cache_key) {
        return None;
    }
    ensure_cache_dir(cache_dir).ok()?;
    let ext = infer_video_extension(video_path, mime_type);
    let Some(jpeg_bytes) = native::extract_jpeg(cache_dir, video_path, ext, MAX_POSTER_DIMENSION)
    else {
        remember_failed(cache_key);
        return None;
    };
    if jpeg_bytes.len() < 4 || jpeg_bytes[0] != 0xFF || jpeg_bytes[1] != 0xD8 {
        remember_failed(cache_key);
        return None;
    }
    write_poster_atomically(cache_dir, &final_path, &jpeg_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infers_extension_from_path_or_mime_and_rejects_bad_cache_keys() {
        assert_eq!(
            infer_video_extension(Path::new("/tmp/blob-no-ext"), "video/mp4"),
            "mp4"
        );
        assert_eq!(
            infer_video_extension(Path::new("/tmp/blob-no-ext"), "video/quicktime"),
            "mov"
        );
        assert_eq!(
            infer_video_extension(Path::new("/tmp/demo.webm"), "application/octet-stream"),
            "webm"
        );
        assert!(!valid_cache_key("../escape"));
        assert!(!valid_cache_key(""));
        assert!(valid_cache_key("abc-123_XYZ"));
    }

    #[test]
    fn returns_existing_cached_poster_and_rejects_corrupt_video_cleanly() {
        let temp = tempfile::tempdir().unwrap();
        let cache_dir = temp.path().join("posters");
        fs::create_dir_all(&cache_dir).unwrap();

        let fake_video = temp.path().join("not-a-real-video");
        fs::write(&fake_video, b"corrupt-mp4-payload").unwrap();

        // Corrupt video returns None and leaves no stray probe or tmp files behind.
        assert!(
            ensure_video_poster_file(&cache_dir, "bad-video-key", &fake_video, "video/mp4")
                .is_none()
        );
        let leftovers: Vec<_> = fs::read_dir(&cache_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .collect();
        assert!(leftovers.is_empty(), "expected no leftover probe/tmp files");

        // Pre-cached poster is returned immediately.
        let cached_path = cache_dir.join("cached-key.jpg");
        fs::write(&cached_path, &[0xFF, 0xD8, 0xFF, 0xD9]).unwrap();
        let resolved =
            ensure_video_poster_file(&cache_dir, "cached-key", &fake_video, "video/mp4").unwrap();
        assert_eq!(resolved, cached_path);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn extracts_non_black_poster_from_extensionless_mp4_with_black_intro() {
        let ffmpeg = std::process::Command::new("ffmpeg")
            .arg("-version")
            .output();
        if !ffmpeg.is_ok_and(|o| o.status.success()) {
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let cache_dir = temp.path().join("posters");
        let generated_mp4 = temp.path().join("sample.mp4");

        // 0.0-1.4s pure black intro, 1.4-4.5s bright testsrc2 colorful pattern (portrait 180x320).
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=180x320:d=1.4:r=25",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=s=180x320:d=3.1:r=25",
                "-filter_complex",
                "[0:v][1:v]concat=n=2:v=1:a=0,format=yuv420p[v]",
                "-map",
                "[v]",
                "-c:v",
                "libx264",
                "-movflags",
                "+faststart",
            ])
            .arg(&generated_mp4)
            .output()
            .unwrap();
        assert!(
            status.status.success(),
            "ffmpeg failed: {}",
            String::from_utf8_lossy(&status.stderr)
        );

        // Rename to an extensionless path mimicking Keyline's `artifacts/<uuid>` blob storage.
        let blob_path = temp.path().join("blob-without-extension");
        fs::rename(&generated_mp4, &blob_path).unwrap();

        let poster_path = ensure_video_poster_file(
            &cache_dir,
            "real-mp4-black-intro",
            &blob_path,
            "video/mp4",
        )
        .expect("AVFoundation should extract a JPEG poster from an extensionless MP4 blob");

        let jpeg_bytes = fs::read(&poster_path).unwrap();
        assert!(jpeg_bytes.len() > 1500, "poster JPEG should contain real visual detail, got {} bytes", jpeg_bytes.len());
        assert_eq!(&jpeg_bytes[0..2], &[0xFF, 0xD8]);

        // Ensure no temporary probe symlinks or partial files leaked in cache_dir.
        let names: Vec<String> = fs::read_dir(&cache_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["real-mp4-black-intro.jpg".to_owned()]);
    }
}
