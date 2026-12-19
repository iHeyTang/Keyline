// Placement is calculated in physical pixels. The OS owns the non-client frame.
#[cfg(windows)]
use tauri::{PhysicalPosition, PhysicalSize, WebviewWindow};

fn fit_axis(
    start: i32,
    extent: u32,
    frame: u32,
    pos: i32,
    requested: u32,
    center: bool,
) -> (i32, u32) {
    let size = requested.min(extent.saturating_sub(frame).max(1));
    let slack = extent.saturating_sub(size + frame) as i32;
    let origin = if center {
        start + slack / 2
    } else {
        pos.clamp(start, start + slack)
    };
    (origin, size)
}

#[cfg(windows)]
pub(super) fn fit_window(win: &WebviewWindow, first_show: bool) -> tauri::Result<()> {
    if win.is_maximized()? || win.is_fullscreen()? {
        return Ok(());
    }
    let monitor = if first_show {
        crate::platform::cursor_monitor(win).ok().flatten()
    } else {
        win.current_monitor()?
    };
    let Some(monitor) = monitor.or(win.primary_monitor()?) else {
        return Ok(());
    };
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    // Move the hidden window to its target monitor before measuring its DPI-specific borders.
    if first_show {
        win.set_position(PhysicalPosition::new(area.position.x, area.position.y))?;
    }
    let pos = win.outer_position()?;
    let outer = win.outer_size()?;
    let inner = win.inner_size()?;
    let requested = if first_show {
        tauri::LogicalSize::new(1220.0, 820.0).to_physical::<u32>(scale)
    } else {
        inner
    };
    let (x, w) = fit_axis(
        area.position.x,
        area.size.width,
        outer.width.saturating_sub(inner.width),
        pos.x,
        requested.width,
        first_show,
    );
    let (y, h) = fit_axis(
        area.position.y,
        area.size.height,
        outer.height.saturating_sub(inner.height),
        pos.y,
        requested.height,
        first_show,
    );
    let size = PhysicalSize::new(w, h);
    if size != inner {
        win.set_size(size)?;
    }
    let target = PhysicalPosition::new(x, y);
    if pos != target {
        win.set_position(target)?;
    }
    Ok(())
}

#[cfg(windows)]
pub(super) fn taskbar_status(win: &WebviewWindow, running: usize, urgent: usize) {
    use tauri::window::{ProgressBarState, ProgressBarStatus};
    let _ = win.set_progress_bar(ProgressBarState {
        status: Some(if running > 0 {
            ProgressBarStatus::Indeterminate
        } else {
            ProgressBarStatus::None
        }),
        progress: None,
    });
    // Keep pending decisions visible even when the task is waiting and no longer running.
    let badge = (urgent > 0).then(|| {
        let mut pixels = vec![0u8; 16 * 16 * 4];
        for (i, rgba) in pixels.chunks_exact_mut(4).enumerate() {
            let (x, y) = ((i % 16) as i32, (i / 16) as i32);
            if (2 * x - 15).pow(2) + (2 * y - 15).pow(2) <= 225 {
                let mark = (7..=8).contains(&x) && ((3..=9).contains(&y) || (11..=12).contains(&y));
                rgba.copy_from_slice(if mark {
                    &[37, 30, 17, 255]
                } else {
                    &[255, 187, 53, 255]
                });
            }
        }
        tauri::image::Image::new_owned(pixels, 16, 16)
    });
    let _ = win.set_overlay_icon(badge);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn client_and_native_frame_fit_above_taskbar_at_150_percent() {
        assert_eq!(fit_axis(0, 1008, 58, 0, 1230, true), (0, 950));
        assert_eq!(fit_axis(-1920, 1920, 16, 0, 1830, true), (-1883, 1830));
    }
    #[test]
    fn restoring_a_snapped_window_keeps_its_zone_and_clamps_offscreen_positions() {
        assert_eq!(fit_axis(0, 1920, 16, 960, 944, false), (960, 944));
        assert_eq!(fit_axis(60, 1000, 40, -1300, 750, false), (60, 750));
        assert_eq!(fit_axis(-1600, 1600, 16, 400, 800, false), (-816, 800));
    }
}
