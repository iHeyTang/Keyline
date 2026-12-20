use std::{
    fs::{self, File},
    io::Read,
    path::{Component, Path, PathBuf},
};

use base64::{engine::general_purpose::STANDARD, Engine};

use super::{AxNode, AxReader, CfObject, Point, URL_LIMIT};
use crate::context::{ContextFile, ContextFolder, ContextImage, MAX_IMAGE_BYTES};

#[path = "macos_image_screen.rs"]
mod screen;

const INLINE_LIMIT: usize = MAX_IMAGE_BYTES.div_ceil(3) * 4 + 128;

fn file_path(value: &str) -> Option<PathBuf> {
    let resolved = super::resolve_file_reference_url(value);
    let target = resolved.as_deref().unwrap_or(value).trim();
    let url = tauri::Url::parse(target).ok()?;
    if url.scheme() != "file" || url.host_str().is_some_and(|host| host != "localhost") {
        return None;
    }
    let path = url.to_file_path().ok()?;
    if path.starts_with("/.file/") {
        return None;
    }
    Some(path)
}

pub(super) fn file_image(path: &Path) -> Option<ContextImage> {
    let info = fs::symlink_metadata(path).ok()?;
    if !info.is_file() || info.len() > MAX_IMAGE_BYTES as u64 {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let mut bytes = Vec::new();
    (&mut file).take(26).read_to_end(&mut bytes).ok()?;
    ContextImage::format(&bytes)?;
    file.take(MAX_IMAGE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    ContextImage::from_bytes(
        Some(path.file_name()?.to_string_lossy().into_owned()),
        bytes,
    )
}

fn inline_image(value: &str) -> Option<ContextImage> {
    let (mime, bytes) = value.strip_prefix("data:image/")?.split_once(";base64,")?;
    if mime.len() > 32 || bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4 {
        return None;
    }
    let image = ContextImage::from_bytes(None, STANDARD.decode(bytes).ok()?)?;
    (image.mime.strip_prefix("image/") == Some(mime)).then_some(image)
}

fn finder_base_folder(reader: &AxReader, window: Option<&CfObject>) -> Option<PathBuf> {
    if let Some(win) = window {
        for attr in [c"AXDocument", c"AXURL"] {
            if let Some(folder) = reader
                .url_string(win, attr, URL_LIMIT)
                .and_then(|url| file_path(&url))
            {
                return Some(folder);
            }
        }
    }
    if window.is_none() {
        if let Some(home) = std::env::var_os("HOME") {
            let desktop = PathBuf::from(home).join("Desktop");
            if fs::symlink_metadata(&desktop).is_ok_and(|meta| meta.is_dir()) {
                return Some(desktop);
            }
        }
    }
    None
}

fn resolve_finder_name_in_folder(name: &str, folder: &Path) -> Option<PathBuf> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut components = Path::new(trimmed).components();
    if !matches!(components.next(), Some(Component::Normal(_))) || components.next().is_some() {
        return None;
    }
    let joined = folder.join(trimmed);
    if fs::symlink_metadata(&joined).is_ok() {
        return Some(joined);
    }
    // In Finder Column View, AXDocument often already points to the selected folder itself.
    if folder.file_name().and_then(|n| n.to_str()) == Some(trimmed)
        && fs::symlink_metadata(folder).is_ok()
    {
        return Some(folder.to_path_buf());
    }
    None
}

fn finder_url_in_subtree(reader: &AxReader, item: &CfObject, depth: usize) -> Option<PathBuf> {
    if let Some(path) = reader
        .url_string(item, c"AXURL", URL_LIMIT)
        .and_then(|url| file_path(&url))
    {
        return Some(path);
    }
    if depth == 0 || !reader.active() {
        return None;
    }
    for child in reader.children(item, 8) {
        if let Some(path) = finder_url_in_subtree(reader, &child, depth - 1) {
            return Some(path);
        }
    }
    None
}

fn finder_name_path_in_subtree(
    reader: &AxReader,
    item: &CfObject,
    folder: &Path,
    depth: usize,
) -> Option<PathBuf> {
    for attr in [c"AXFilename", c"AXValue", c"AXTitle"] {
        if let Some(name) = reader.label(item, attr) {
            if let Some(resolved) = resolve_finder_name_in_folder(&name, folder) {
                return Some(resolved);
            }
        }
    }
    if depth == 0 || !reader.active() {
        return None;
    }
    for child in reader.children(item, 8) {
        if let Some(resolved) = finder_name_path_in_subtree(reader, &child, folder, depth - 1) {
            return Some(resolved);
        }
    }
    None
}

fn finder_item_path(
    reader: &AxReader,
    item: &CfObject,
    window: Option<&CfObject>,
) -> Option<PathBuf> {
    // 1) Prefer exact AXURL on the item or its List/Column/Icon descendants (AXRow -> AXCell -> AXGroup -> AXTextField/AXImage).
    if let Some(path) = finder_url_in_subtree(reader, item, 3) {
        return Some(path);
    }
    // 2) Fall back to AXFilename / AXValue / AXTitle verified against the window's AXDocument folder (or Desktop).
    let folder = finder_base_folder(reader, window)?;
    finder_name_path_in_subtree(reader, item, &folder, 3)
}

pub(super) fn finder_hit_path(
    reader: &AxReader,
    path: &[AxNode],
    window: Option<&CfObject>,
) -> Option<PathBuf> {
    path.iter()
        .take_while(|node| !matches!(node.role.as_str(), "AXWindow" | "AXApplication"))
        .filter(|node| {
            matches!(
                node.role.as_str(),
                "AXTextField" | "AXStaticText" | "AXImage" | "AXCell" | "AXRow" | "AXGroup"
            )
        })
        .find_map(|node| finder_item_path(reader, &node.element, window))
}

pub(super) fn finder_selection_paths(
    reader: &AxReader,
    path: &[AxNode],
    window: Option<&CfObject>,
    pid: i32,
) -> Vec<PathBuf> {
    use super::pid_of;
    const LIMIT: usize = crate::context::MAX_MATERIAL_FILES;

    let mut selected_elements = path
        .iter()
        .filter(|node| {
            matches!(
                node.role.as_str(),
                "AXList" | "AXOutline" | "AXTable" | "AXBrowser" | "AXScrollArea" | "AXLayoutArea" | "AXGroup"
            )
        })
        .find_map(|node| {
            [c"AXSelectedRows", c"AXSelectedChildren"]
                .into_iter()
                .filter_map(|attribute| reader.element_list(&node.element, attribute, LIMIT))
                .find(|items| !items.is_empty())
        })
        .unwrap_or_default();

    // If right-click landed outside the outline/list (e.g. blank area), inspect Finder's focused element too.
    if selected_elements.is_empty() {
        if let Some(app_node) = path.iter().rev().find(|node| node.role == "AXApplication") {
            if let Some(focused) = reader
                .element(&app_node.element, c"AXFocusedUIElement")
                .filter(|el| pid_of(el) == Some(pid))
            {
                selected_elements = [c"AXSelectedRows", c"AXSelectedChildren"]
                    .into_iter()
                    .filter_map(|attribute| reader.element_list(&focused, attribute, LIMIT))
                    .find(|items| !items.is_empty())
                    .unwrap_or_default();
            }
        }
    }

    selected_elements
        .into_iter()
        .filter(|item| pid_of(item) == Some(pid))
        .filter_map(|item| finder_item_path(reader, &item, window))
        .collect()
}

pub(super) fn finder_items(
    reader: &AxReader,
    path: &[AxNode],
    window: Option<&CfObject>,
    pid: i32,
    hit: Option<PathBuf>,
) -> (Vec<ContextFile>, Vec<ContextFolder>) {
    const LIMIT: usize = crate::context::MAX_MATERIAL_FILES;
    let mut paths = finder_selection_paths(reader, path, window, pid);
    if let Some(hit) = hit {
        if !paths.contains(&hit) {
            paths = vec![hit];
        }
    }
    let mut seen = std::collections::HashSet::new();
    let mut files = Vec::new();
    let mut folders = Vec::new();
    for item_path in paths.into_iter().filter(|p| seen.insert(p.clone())) {
        if files.len() < LIMIT {
            if let Some(file) = ContextFile::open(&item_path) {
                files.push(file);
                continue;
            }
        }
        if folders.len() < LIMIT {
            if let Some(folder) = ContextFolder::open(&item_path) {
                folders.push(folder);
            }
        }
    }
    (files, folders)
}

pub(super) fn capture(
    reader: &AxReader,
    path: &[AxNode],
    window: Option<&CfObject>,
    app_id: &str,
    pid: i32,
    point: Point,
) -> Option<ContextImage> {
    let target = path
        .iter()
        .take_while(|node| {
            !matches!(
                node.role.as_str(),
                "AXWindow" | "AXWebArea" | "AXApplication"
            )
        })
        .find(|node| node.role == "AXImage")?;
    let url = reader.url_string(&target.element, c"AXURL", INLINE_LIMIT);
    if let Some(image) = url.as_deref().and_then(inline_image) {
        return Some(image);
    }
    // A web AX node can contain arbitrary URLs. Only defer to local file URLs from native file viewers.
    if matches!(
        app_id,
        "com.apple.Preview" | "com.apple.quicklook.ui.helper"
    ) {
        if let Some(image) = url
            .as_deref()
            .and_then(file_path)
            .or_else(|| file_path(&reader.url_string(window?, c"AXDocument", URL_LIMIT)?))
            .and_then(|path| file_image(&path))
        {
            return Some(image);
        }
    }
    screen::capture(reader, &target.element, path, window?, pid, point)
}
