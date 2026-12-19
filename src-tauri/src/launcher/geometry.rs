use std::{fs, io, path::PathBuf, sync::Mutex, thread, time::Duration};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, LogicalSize, Manager, Monitor, PhysicalPosition, WebviewWindow};

use crate::{platform, records};

const DEFAULT_WIDTH: f64 = 640.0;
const DEFAULT_HEIGHT: f64 = 110.0;
const MIN_WIDTH: f64 = 520.0;
// Windows allows native edge resizing. Keep the input (64) and dispatch bar (46) visible.
const MIN_HEIGHT: f64 = if cfg!(windows) { DEFAULT_HEIGHT } else { 84.0 };
const SAVE_INTERVAL: Duration = Duration::from_millis(250);
const GEOMETRY_LIMIT: u64 = 8_192;

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
struct Placement {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
struct Geometry {
    monitor_name: Option<String>,
    monitor_x: i32,
    monitor_y: i32,
    placement: Placement,
}

#[derive(Default)]
struct StoredGeometry {
    geometry: Option<Geometry>,
    observed: Option<Geometry>,
    dirty: bool,
    scheduled: bool,
}

#[derive(Default)]
pub(super) struct LauncherGeometry(Mutex<StoredGeometry>);

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|directory| directory.join("launcher-geometry.json"))
        .map_err(records::friendly)
}

fn load(app: &AppHandle) -> Result<Option<Geometry>, String> {
    let file = path(app)?;
    match fs::symlink_metadata(&file) {
        Ok(_) => records::read_json(&file, GEOMETRY_LIMIT).map(Some),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(records::friendly(error)),
    }
}

pub(super) fn initialize(app: &AppHandle) {
    match load(app) {
        Ok(geometry) => app.state::<LauncherGeometry>().0.lock().unwrap().geometry = geometry,
        Err(error) => eprintln!("Could not read launcher geometry: {error}"),
    }
}

fn outer_size(width: f64, height: f64) -> LogicalSize<f64> {
    let gutter = 2.0 * platform::LAUNCHER_SHADOW_INSET;
    LogicalSize::new(width + gutter, height + gutter)
}

fn usable_size(monitor: &Monitor) -> LogicalSize<f64> {
    monitor.work_area().size.to_logical(monitor.scale_factor())
}

fn fit(
    available: LogicalSize<f64>,
    size: LogicalSize<f64>,
    offsets: Option<(f64, f64)>,
) -> Placement {
    let width = size
        .width
        .clamp(MIN_WIDTH.min(available.width), available.width);
    let height = size
        .height
        .clamp(MIN_HEIGHT.min(available.height), available.height);
    let (x, y) = offsets.unwrap_or((
        (available.width - width) / 2.0,
        (available.height - height) / 3.0,
    ));
    Placement {
        x: x.clamp(0.0, available.width - width),
        y: y.clamp(0.0, available.height - height),
        width,
        height,
    }
}

fn remembered_monitor(window: &WebviewWindow, saved: &Geometry) -> tauri::Result<Option<Monitor>> {
    let monitors = window.available_monitors()?;
    let mut candidates = monitors
        .into_iter()
        .filter(|monitor| monitor.name() == saved.monitor_name.as_ref());
    let first = candidates.next();
    if let Some(monitor) = first.as_ref().filter(|monitor| {
        monitor.position().x == saved.monitor_x && monitor.position().y == saved.monitor_y
    }) {
        return Ok(Some(monitor.clone()));
    }
    let second = candidates.next();
    if second.is_none() && saved.monitor_name.is_some() {
        return Ok(first);
    }
    Ok(second.into_iter().chain(candidates).find(|monitor| {
        monitor.position().x == saved.monitor_x && monitor.position().y == saved.monitor_y
    }))
}

fn apply(window: &WebviewWindow, monitor: &Monitor, placement: Placement) -> tauri::Result<()> {
    apply_with_animation(window, monitor, placement, false)
}

fn apply_with_animation(
    window: &WebviewWindow,
    monitor: &Monitor,
    placement: Placement,
    animate: bool,
) -> tauri::Result<()> {
    let scale = monitor.scale_factor();
    let inset = platform::LAUNCHER_SHADOW_INSET;
    let area = monitor.work_area();
    let to_physical = |value: f64| (value * scale).round() as i32;
    let origin = PhysicalPosition::new(
        area.position
            .x
            .saturating_add(to_physical(placement.x - inset)),
        area.position
            .y
            .saturating_add(to_physical(placement.y - inset)),
    );
    if animate {
        platform::animate_panel_frame(
            window,
            origin,
            outer_size(placement.width, placement.height),
            scale,
            Duration::from_millis(210),
        )
    } else {
        platform::set_panel_frame(
            window,
            origin,
            outer_size(placement.width, placement.height),
            scale,
        )
    }
}

pub(super) fn restore(window: &WebviewWindow, preserve_height: bool) -> tauri::Result<()> {
    let state = window.state::<LauncherGeometry>();
    let saved = state.0.lock().unwrap().geometry.clone();
    let remembered = saved
        .as_ref()
        .map(|geometry| remembered_monitor(window, geometry))
        .transpose()?
        .flatten();
    let offsets = remembered
        .as_ref()
        .zip(saved.as_ref())
        .map(|(_, saved)| (saved.placement.x, saved.placement.y));
    let monitor = if remembered.is_some() {
        remembered
    } else {
        platform::cursor_monitor(window)?.or(window.primary_monitor()?)
    };
    let Some(monitor) = monitor else {
        return Ok(());
    };
    let available = usable_size(&monitor);
    if available.width <= 0.0 || available.height <= 0.0 {
        return Ok(());
    }
    window.set_min_size(Some(outer_size(
        MIN_WIDTH.min(available.width),
        MIN_HEIGHT.min(available.height),
    )))?;
    let size = saved
        .map(|saved| {
            let height = if preserve_height {
                saved.placement.height.clamp(DEFAULT_HEIGHT, 520.0)
            } else {
                DEFAULT_HEIGHT
            };
            LogicalSize::new(saved.placement.width.clamp(MIN_WIDTH, 820.0), height)
        })
        .unwrap_or(LogicalSize::new(DEFAULT_WIDTH, DEFAULT_HEIGHT));
    apply(window, &monitor, fit(available, size, offsets))?;
    let observed = current(window)?;
    state.0.lock().unwrap().observed = observed;
    Ok(())
}

fn offsets(window: &WebviewWindow, monitor: &Monitor) -> tauri::Result<(f64, f64)> {
    let scale = monitor.scale_factor();
    let position = window.outer_position()?;
    // Tao reports macOS global positions at the current window's backing scale.
    #[cfg(target_os = "macos")]
    let position = position
        .to_logical::<f64>(window.scale_factor()?)
        .to_physical::<i32>(scale);
    let area = monitor.work_area();
    let inset = platform::LAUNCHER_SHADOW_INSET;
    Ok((
        (f64::from(position.x) - f64::from(area.position.x)) / scale + inset,
        (f64::from(position.y) - f64::from(area.position.y)) / scale + inset,
    ))
}

pub(super) fn resize(
    window: &WebviewWindow,
    width: f64,
    height: f64,
    animate: bool,
) -> tauri::Result<()> {
    if !window.is_visible()? {
        return Ok(());
    }
    let Some(monitor) = window.current_monitor()?.or(window.primary_monitor()?) else {
        return Ok(());
    };
    let available = usable_size(&monitor);
    if available.width <= 0.0 || available.height <= 0.0 {
        return Ok(());
    }
    let width_min = MIN_WIDTH.min(available.width);
    let height_min = MIN_HEIGHT.min(available.height);
    let (x, y) = offsets(window, &monitor)?;
    let x = x.clamp(0.0, available.width - width_min);
    let y = y.clamp(0.0, available.height - height_min);
    let placement = Placement {
        x,
        y,
        width: width.clamp(width_min, (available.width - x).max(width_min)),
        height: height.clamp(height_min, (available.height - y).max(height_min)),
    };
    apply_with_animation(window, &monitor, placement, animate)
}

fn current(window: &WebviewWindow) -> tauri::Result<Option<Geometry>> {
    let Some(monitor) = window.current_monitor()? else {
        return Ok(None);
    };
    let (x, y) = offsets(window, &monitor)?;
    let size = window
        .outer_size()?
        .to_logical::<f64>(window.scale_factor()?);
    let gutter = 2.0 * platform::LAUNCHER_SHADOW_INSET;
    Ok(Some(Geometry {
        monitor_name: monitor.name().cloned(),
        monitor_x: monitor.position().x,
        monitor_y: monitor.position().y,
        placement: Placement {
            x,
            y,
            width: size.width - gutter,
            height: size.height - gutter,
        },
    }))
}

pub(super) fn observe(window: &WebviewWindow) {
    if !window.is_visible().unwrap_or(false) {
        return;
    }
    let Ok(Some(geometry)) = current(window) else {
        return;
    };
    let state = window.state::<LauncherGeometry>();
    let mut data = state.0.lock().unwrap();
    if data.observed.as_ref() == Some(&geometry) {
        return;
    }
    data.observed = Some(geometry.clone());
    if data.geometry.as_ref() == Some(&geometry) {
        return;
    }
    data.geometry = Some(geometry);
    data.dirty = true;
    if data.scheduled {
        return;
    }
    data.scheduled = true;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        thread::sleep(SAVE_INTERVAL);
        flush(&app);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minimum_launcher_size_keeps_the_windows_dispatch_bar_visible() {
        let placement = fit(LogicalSize::new(960.0, 540.0), LogicalSize::new(500.0, 84.0), None);
        assert_eq!(placement.width, 520.0);
        assert_eq!(placement.height, if cfg!(windows) { 110.0 } else { 84.0 });
    }

    #[test]
    fn remembered_geometry_fits_smaller_displays_and_work_areas() {
        let saved_size = LogicalSize::new(760.0, 500.0);
        let placement = fit(
            LogicalSize::new(800.0, 520.0),
            saved_size,
            Some((650.0, -32.0)),
        );
        assert_eq!(
            (placement.x, placement.y, placement.width, placement.height),
            (40.0, 0.0, 760.0, 500.0)
        );

        let placement = fit(LogicalSize::new(500.0, 300.0), saved_size, None);
        assert_eq!(
            (placement.x, placement.y, placement.width, placement.height),
            (0.0, 0.0, 500.0, 300.0)
        );
    }
}

pub(super) fn flush(app: &AppHandle) {
    let state = app.state::<LauncherGeometry>();
    let mut data = state.0.lock().unwrap();
    data.scheduled = false;
    if !data.dirty {
        return;
    }
    match path(app).and_then(|file| records::save_json(&file, &data.geometry, GEOMETRY_LIMIT)) {
        Ok(()) => data.dirty = false,
        Err(error) => eprintln!("Could not save launcher geometry: {error}"),
    }
}
