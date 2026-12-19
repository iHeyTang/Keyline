/// Bounds in workspace CSS pixels. Recompute the native rectangle on every
/// move / DPI change, even if the renderer has not sent new layout metrics.
#[derive(Clone, Copy)]
pub(crate) struct Viewport {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Viewport {
    pub fn client_rect(
        self,
        scale: f64,
        client_width: i32,
        client_height: i32,
    ) -> Option<(i32, i32, i32, i32)> {
        if ![self.x, self.y, self.width, self.height, scale]
            .iter()
            .all(|v| v.is_finite())
            || self.width <= 2.0
            || self.height <= 2.0
            || scale <= 0.0
            || client_width <= 0
            || client_height <= 0
        {
            return None;
        }
        // Keep a shrinking workspace from leaving a floating strip over other apps.
        let edge = |v: f64, limit| ((v * scale).round() as i32).clamp(0, limit);
        let x = edge(self.x, client_width);
        let y = edge(self.y, client_height);
        let w = edge(self.x + self.width, client_width) - x;
        let h = edge(self.y + self.height, client_height) - y;
        (w > 0 && h > 0).then_some((x, y, w, h))
    }
}

#[cfg(test)]
mod tests {
    use super::Viewport;

    #[test]
    fn recomputes_viewport_for_new_dpi_and_clips_live_resize() {
        let view = Viewport {
            x: 20.,
            y: 60.,
            width: 600.,
            height: 400.,
        };
        assert_eq!(view.client_rect(1., 800, 600), Some((20, 60, 600, 400)));
        assert_eq!(view.client_rect(1.5, 1200, 900), Some((30, 90, 900, 600)));
        assert_eq!(view.client_rect(1.5, 720, 600), Some((30, 90, 690, 510)));
        assert_eq!(view.client_rect(1., 20, 80), None);
        assert_eq!(view.client_rect(1., 0, 0), None);
        assert_eq!(view.client_rect(f64::NAN, 800, 600), None);
    }
}
