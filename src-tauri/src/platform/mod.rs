#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::*;

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use windows::*;

use std::{
    cmp::Reverse,
    collections::{HashSet, VecDeque},
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};

pub const CONTEXT_SHADOW_INSET: f64 = if cfg!(target_os = "macos") { 32.0 } else { 0.0 };
pub const LAUNCHER_SHADOW_INSET: f64 = if cfg!(target_os = "macos") { 60.0 } else { 0.0 };

pub struct AppEntry {
    pub name: String,
    pub alias: String,
    pub location: String,
    pub icon: Option<String>,
    pub target: PathBuf,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileHit {
    pub path: String,
    pub name: String,
    pub parent_label: String,
    pub is_dir: bool,
    pub ext: String,
    pub modified_ms: u64,
}

#[derive(Clone, Copy, Debug)]
pub struct ScreenRect {
    pub display_id: u32,
    pub quartz_x: f64,
    pub quartz_y: f64,
    pub cocoa_x: f64,
    pub cocoa_y: f64,
    pub width: f64,
    pub height: f64,
    pub scale: f64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemColors {
    pub accent: String,
    pub selection: String,
    pub selection_text: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeNotificationDeliveryStatus {
    Delivered,
    DeliveredToPet,
    BannersDisabled,
    DeliveredQuietly,
    Denied,
    Unsupported,
    Failed,
}

#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeNotificationDeliveryReport {
    pub status: NativeNotificationDeliveryStatus,
    pub alert_style: &'static str,
    pub display_mirrored: bool,
    pub detail: Option<String>,
}

pub(crate) fn entries_under(root: &std::path::Path, extension: &str, depth: u8) -> Vec<PathBuf> {
    let Ok(entries) = root.read_dir() else {
        return Vec::new();
    };

    let mut found = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
        {
            found.push(path);
        } else if depth > 0 && entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            found.extend(entries_under(&path, extension, depth - 1));
        }
    }
    found
}

const NOISY_DIR_SEGMENTS: &[&str] = &[
    ".git",
    "node_modules",
    "Library",
    ".Trash",
    ".worktrees",
    "target",
    "__pycache__",
    "DerivedData",
    "AppData",
];

fn is_bundle_segment(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    lower.ends_with(".app")
        || lower.ends_with(".framework")
        || lower.ends_with(".bundle")
        || lower.ends_with(".kext")
        || lower.ends_with(".xpc")
}

pub(crate) fn is_noisy_local_path(path: &Path, home: Option<&Path>) -> bool {
    let check_path = home
        .and_then(|h| path.strip_prefix(h).ok())
        .unwrap_or(path);
    let segments: Vec<String> = check_path
        .components()
        .filter_map(|comp| match comp {
            Component::Normal(os) => Some(os.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    if segments.is_empty() {
        return true;
    }
    let last_idx = segments.len() - 1;
    for (idx, seg) in segments.iter().enumerate() {
        if seg.starts_with('.') {
            return true;
        }
        if NOISY_DIR_SEGMENTS
            .iter()
            .any(|noisy| seg.eq_ignore_ascii_case(noisy))
        {
            return true;
        }
        // Skip files inside macOS .app/.framework bundles as well as .app bundles themselves
        // (installed apps are already indexed via app_catalog).
        if idx < last_idx && is_bundle_segment(seg) {
            return true;
        }
        if idx == last_idx && seg.to_ascii_lowercase().ends_with(".app") {
            return true;
        }
    }
    false
}

pub(crate) fn format_parent_label(path: &Path, home: Option<&Path>) -> String {
    let Some(parent) = path.parent() else {
        return String::new();
    };
    if let Some(h) = home {
        if parent == h {
            return "~".to_owned();
        }
        if let Ok(rel) = parent.strip_prefix(h) {
            let text = rel.to_string_lossy();
            if text.is_empty() {
                return "~".to_owned();
            }
            return format!("~/{text}");
        }
    }
    parent.to_string_lossy().into_owned()
}

pub(crate) fn scan_shallow_dirs(
    roots: &[PathBuf],
    query_lower: &str,
    max_depth: usize,
    max_entries: usize,
    out: &mut Vec<PathBuf>,
) {
    if query_lower.is_empty() {
        return;
    }
    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
    for root in roots {
        if root.is_dir() {
            queue.push_back((root.clone(), 0));
        }
    }
    let mut visited = 0usize;
    while let Some((dir, depth)) = queue.pop_front() {
        if visited >= max_entries {
            break;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited > max_entries {
                break;
            }
            let file_name_os = entry.file_name();
            let file_name = file_name_os.to_string_lossy();
            if file_name.starts_with('.') {
                continue;
            }
            if NOISY_DIR_SEGMENTS
                .iter()
                .any(|noisy| file_name.eq_ignore_ascii_case(noisy))
            {
                continue;
            }
            if is_bundle_segment(&file_name) {
                continue;
            }
            let path = entry.path();
            if file_name.to_lowercase().contains(query_lower) {
                out.push(path.clone());
            }
            if depth + 1 < max_depth && entry.file_type().is_ok_and(|ft| ft.is_dir()) {
                queue.push_back((path, depth + 1));
            }
        }
    }
}

pub(crate) fn rank_and_dedupe_file_hits(
    paths: Vec<PathBuf>,
    home: Option<&Path>,
    query: &str,
    limit: usize,
) -> Vec<LocalFileHit> {
    let q_lower = query.trim().to_lowercase();
    if q_lower.is_empty() || limit == 0 {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut scored: Vec<((u8, usize, usize, Reverse<u64>, String), LocalFileHit)> = Vec::new();

    for path in paths {
        if is_noisy_local_path(&path, home) {
            continue;
        }
        let dedupe_key = path.to_string_lossy().into_owned();
        if !seen.insert(dedupe_key.clone()) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        let Some(name_os) = path.file_name() else {
            continue;
        };
        let name = name_os.to_string_lossy().into_owned();
        if name.is_empty() {
            continue;
        }
        let is_dir = meta.is_dir();
        let ext = if is_dir {
            String::new()
        } else {
            path.extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase()
        };
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let parent_label = format_parent_label(&path, home);

        let name_lower = name.to_lowercase();
        let stem_lower = path
            .file_stem()
            .map(|s| s.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        let tier = if name_lower == q_lower || (!stem_lower.is_empty() && stem_lower == q_lower) {
            0u8
        } else if name_lower.starts_with(&q_lower) {
            1u8
        } else if name_lower.contains(&q_lower) {
            2u8
        } else {
            3u8
        };
        let rel_depth = home
            .and_then(|h| path.strip_prefix(h).ok())
            .unwrap_or(&path)
            .components()
            .count();
        let path_len = dedupe_key.chars().count();

        let hit = LocalFileHit {
            path: dedupe_key,
            name,
            parent_label,
            is_dir,
            ext,
            modified_ms,
        };
        scored.push(((tier, rel_depth, path_len, Reverse(modified_ms), name_lower), hit));
    }

    scored.sort_by(|a, b| a.0.cmp(&b.0));
    scored.into_iter().take(limit).map(|(_, hit)| hit).collect()
}

#[cfg(test)]
mod local_search_tests {
    use super::*;

    #[test]
    fn filters_noisy_paths_and_hidden_segments() {
        let home = PathBuf::from("/Users/alice");
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/repo/.git/HEAD"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/app/node_modules/react/index.js"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/Library/Caches/foo.txt"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/.Trash/old.pdf"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/proj/.worktrees/a/file.rs"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/proj/target/debug/bin"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/Documents/.secret"),
            Some(&home)
        ));
        assert!(is_noisy_local_path(
            Path::new("/Users/alice/Applications/Foo.app"),
            Some(&home)
        ));
        assert!(!is_noisy_local_path(
            Path::new("/Users/alice/Documents/Q4-report.pdf"),
            Some(&home)
        ));
        assert!(!is_noisy_local_path(
            Path::new("/Users/alice/Desktop/target-plan.md"),
            Some(&home)
        ));
    }

    #[test]
    fn scans_shallow_dirs_and_ranks_exact_before_prefix_before_substring() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let docs = home.join("Documents");
        let sub = docs.join("Sub");
        let deep = sub.join("Deep");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(docs.join("report.pdf"), b"exact").unwrap();
        std::fs::write(docs.join("report-2026.pdf"), b"prefix").unwrap();
        std::fs::write(sub.join("my-report.md"), b"sub").unwrap();
        std::fs::write(deep.join("report-too-deep.txt"), b"deep").unwrap();

        let mut found = Vec::new();
        scan_shallow_dirs(&[docs.clone()], "report", 2, 500, &mut found);
        let ranked = rank_and_dedupe_file_hits(found, Some(home), "report", 6);
        let names: Vec<&str> = ranked.iter().map(|h| h.name.as_str()).collect();
        assert_eq!(names, vec!["report.pdf", "report-2026.pdf", "my-report.md"]);
        assert_eq!(ranked[0].parent_label, "~/Documents");
        assert_eq!(ranked[0].ext, "pdf");
        assert!(!ranked[0].is_dir);
    }
}
