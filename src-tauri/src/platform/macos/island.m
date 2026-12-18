#import <Cocoa/Cocoa.h>

static NSScreen *keylineResolveIslandScreen(int follow_cursor) {
    NSArray<NSScreen *> *screens = [NSScreen screens];
    if (screens.count == 0) {
        return [NSScreen mainScreen];
    }
    if (follow_cursor) {
        NSPoint mouse = [NSEvent mouseLocation];
        for (NSScreen *screen in screens) {
            if (NSPointInRect(mouse, screen.frame)) {
                return screen;
            }
        }
    }
    return screens.firstObject;
}

void keyline_island_configure_window(void *ns_window_ptr) {
    if (!ns_window_ptr) return;
    NSWindow *win = (__bridge NSWindow *)ns_window_ptr;
    NSWindowCollectionBehavior behavior = win.collectionBehavior
        | NSWindowCollectionBehaviorCanJoinAllSpaces
        | NSWindowCollectionBehaviorFullScreenAuxiliary
        | NSWindowCollectionBehaviorStationary
        | NSWindowCollectionBehaviorIgnoresCycle;
    behavior &= ~(NSWindowCollectionBehaviorManaged | NSWindowCollectionBehaviorTransient);
    win.collectionBehavior = behavior;
    win.level = NSMainMenuWindowLevel + 3;
    win.opaque = NO;
    win.backgroundColor = [NSColor clearColor];
    win.hasShadow = NO;
    win.hidesOnDeactivate = NO;
    win.excludedFromWindowsMenu = YES;
    win.movableByWindowBackground = NO;
}

int keyline_island_screen_metrics(
    int follow_cursor,
    double *screen_x,
    double *screen_y,
    double *screen_w,
    double *screen_h,
    double *menu_bar_h,
    double *notch_w,
    double *notch_h,
    double *scale,
    int *has_notch
) {
    NSScreen *screen = keylineResolveIslandScreen(follow_cursor);
    if (!screen) return 0;

    NSRect frame = screen.frame;
    NSRect visible = screen.visibleFrame;
    double topInset = MAX(0.0, NSMaxY(frame) - NSMaxY(visible));
    double backingScale = screen.backingScaleFactor > 0.0 ? screen.backingScaleFactor : 2.0;

    int detectedNotch = 0;
    double detectedNotchW = 0.0;
    double detectedNotchH = topInset > 0.5 ? topInset : 28.0;

    if (@available(macOS 12.0, *)) {
        NSEdgeInsets safe = screen.safeAreaInsets;
        NSRect auxLeft = screen.auxiliaryTopLeftArea;
        NSRect auxRight = screen.auxiliaryTopRightArea;
        if (safe.top > 0.5 && auxLeft.size.width > 0.5 && auxRight.size.width > 0.5) {
            detectedNotch = 1;
            detectedNotchH = safe.top;
            double gap = frame.size.width - auxLeft.size.width - auxRight.size.width;
            if (gap < 120.0) gap = 180.0;
            if (gap > 320.0) gap = 320.0;
            detectedNotchW = gap;
        }
    }

    if (screen_x) *screen_x = frame.origin.x;
    if (screen_y) *screen_y = frame.origin.y;
    if (screen_w) *screen_w = frame.size.width;
    if (screen_h) *screen_h = frame.size.height;
    if (menu_bar_h) *menu_bar_h = topInset > 0.5 ? topInset : 28.0;
    if (notch_w) *notch_w = detectedNotchW;
    if (notch_h) *notch_h = detectedNotchH;
    if (scale) *scale = backingScale;
    if (has_notch) *has_notch = detectedNotch;
    return 1;
}

int keyline_island_set_frame_top_center(
    void *ns_window_ptr,
    double width,
    double height,
    double top_offset,
    int follow_cursor
) {
    if (!ns_window_ptr) return 0;
    NSWindow *win = (__bridge NSWindow *)ns_window_ptr;
    NSScreen *screen = keylineResolveIslandScreen(follow_cursor);
    if (!screen) return 0;

    NSRect frame = screen.frame;
    double clampedW = MAX(140.0, MIN(width, frame.size.width - 16.0));
    double clampedH = MAX(28.0, MIN(height, frame.size.height - 24.0));
    double originX = frame.origin.x + floor((frame.size.width - clampedW) / 2.0);
    double topY = NSMaxY(frame) - MAX(0.0, top_offset);
    double originY = topY - clampedH;

    win.level = NSMainMenuWindowLevel + 3;
    [win setFrame:NSMakeRect(originX, originY, clampedW, clampedH) display:YES animate:NO];
    return 1;
}
