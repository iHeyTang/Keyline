#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>
#import <math.h>

// WindowServer normally displays only the foreground application's cursor.
// Weak-imported optional symbols mirror context/menu_cursor.m so hovering buttons
// in the passive Dynamic Island displays a crisp pointing-hand cursor without stealing focus.
extern int CGSMainConnectionID(void) __attribute__((weak_import));
extern CGError CGSCopyConnectionProperty(int, int, CFStringRef, CFTypeRef *) __attribute__((weak_import));
extern CGError CGSSetConnectionProperty(int, int, CFStringRef, CFTypeRef) __attribute__((weak_import));

typedef void (*KeylineIslandHoverCallback)(int inside);
typedef void (*KeylineIslandPointerCallback)(int inside, double local_x, double local_y);
typedef void (*KeylineIslandOutsideClickCallback)(void);
typedef void (*KeylineIslandClickExpandCallback)(void);
typedef void (*KeylineIslandScreenChangedCallback)(int follow_cursor);

static __weak NSWindow *gIslandWindow = nil;
static double gHitX = 0.0;
static double gHitY = 0.0;
static double gHitW = 240.0;
static double gHitH = 24.0;
static double gRequestedStageW = 632.0;
static double gRequestedStageH = 660.0;
static double gRequestedTopOffset = 0.0;
static BOOL gFollowCursorDisplay = NO;
static uint32_t gActiveDisplayId = 0;
static NSRect gActiveScreenFrame = {{0.0, 0.0}, {0.0, 0.0}};
static BOOL gIslandExpanded = NO;
static BOOL gMouseInside = NO;
static BOOL gPointerDownInside = NO;
static BOOL gPointerInteractive = NO;
static BOOL gCursorOverridden = NO;
static BOOL gEnabledBackgroundCursor = NO;
static NSCursor *gPreviousCursor = nil;
static double gLastPointerX = -10000.0;
static double gLastPointerY = -10000.0;
static BOOL gLastPointerInside = NO;
static id gGlobalMouseMonitor = nil;
static id gLocalMouseMonitor = nil;
static id gAppActiveObserver = nil;
static id gAppResignObserver = nil;
static id gScreenParamsObserver = nil;
static KeylineIslandHoverCallback gHoverCallback = NULL;
static KeylineIslandPointerCallback gPointerCallback = NULL;
static KeylineIslandOutsideClickCallback gOutsideClickCallback = NULL;
static KeylineIslandClickExpandCallback gClickExpandCallback = NULL;
static KeylineIslandScreenChangedCallback gScreenChangedCallback = NULL;

static NSMutableDictionary<NSString *, NSValue *> *gOrigAcceptsFirstMouseMap = nil;

static BOOL keylineDynamicAcceptsFirstMouse(id self, SEL _cmd, NSEvent *event) {
    NSView *view = (NSView *)self;
    if (gIslandWindow && view.window == gIslandWindow) {
        return YES;
    }
    NSString *clsName = NSStringFromClass(object_getClass(self));
    NSValue *origVal = gOrigAcceptsFirstMouseMap[clsName];
    if (origVal) {
        BOOL (*origFn)(id, SEL, NSEvent *) = (BOOL (*)(id, SEL, NSEvent *))[origVal pointerValue];
        if (origFn) return origFn(self, _cmd, event);
    }
    Class superCls = class_getSuperclass(object_getClass(self));
    if (superCls) {
        Method superMethod = class_getInstanceMethod(superCls, _cmd);
        if (superMethod) {
            BOOL (*superFn)(id, SEL, NSEvent *) = (BOOL (*)(id, SEL, NSEvent *))method_getImplementation(superMethod);
            if (superFn && superFn != keylineDynamicAcceptsFirstMouse) {
                return superFn(self, _cmd, event);
            }
        }
    }
    return NO;
}

static void keylineSwizzleAcceptsFirstMouseOnClass(Class cls) {
    if (!cls || cls == [NSView class] || cls == [NSObject class]) return;
    if (!gOrigAcceptsFirstMouseMap) {
        gOrigAcceptsFirstMouseMap = [NSMutableDictionary dictionary];
    }
    NSString *clsName = NSStringFromClass(cls);
    if (!clsName || gOrigAcceptsFirstMouseMap[clsName]) return;

    SEL sel = @selector(acceptsFirstMouse:);
    Method existing = class_getInstanceMethod(cls, sel);
    IMP origImp = existing ? method_getImplementation(existing) : NULL;
    if (origImp == (IMP)keylineDynamicAcceptsFirstMouse) return;

    // Check if cls itself declares acceptsFirstMouse: or inherits it
    BOOL added = class_addMethod(cls, sel, (IMP)keylineDynamicAcceptsFirstMouse, "B@:@");
    if (added) {
        gOrigAcceptsFirstMouseMap[clsName] = [NSValue valueWithPointer:(void *)origImp];
    } else if (existing) {
        gOrigAcceptsFirstMouseMap[clsName] = [NSValue valueWithPointer:(void *)origImp];
        method_setImplementation(existing, (IMP)keylineDynamicAcceptsFirstMouse);
    }
}

static void keylineInstallAcceptsFirstMouseForViewTree(NSView *rootView) {
    keylineSwizzleAcceptsFirstMouseOnClass([WKWebView class]);
    if (!rootView) return;
    NSMutableArray<NSView *> *stack = [NSMutableArray arrayWithObject:rootView];
    while (stack.count > 0) {
        NSView *v = stack.lastObject;
        [stack removeLastObject];
        keylineSwizzleAcceptsFirstMouseOnClass(object_getClass(v));
        for (NSView *sub in v.subviews) {
            [stack addObject:sub];
        }
    }
}

static uint32_t keylineDisplayIdForScreen(NSScreen *screen) {
    if (!screen) return 0;
    NSNumber *num = screen.deviceDescription[@"NSScreenNumber"];
    return num ? [num unsignedIntValue] : 0;
}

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
        // Inclusive boundary pass: macOS top/right screen bezel pixels can sit right on NSMaxX / NSMaxY.
        for (NSScreen *screen in screens) {
            NSRect f = screen.frame;
            if (mouse.x >= NSMinX(f) - 1.0 && mouse.x <= NSMaxX(f) + 1.0
                && mouse.y >= NSMinY(f) - 1.0 && mouse.y <= NSMaxY(f) + 1.0) {
                return screen;
            }
        }
    }
    return screens.firstObject;
}

static BOOL keylinePointInIslandHitRect(NSPoint mouseScreen) {
    NSWindow *win = gIslandWindow;
    if (!win || !win.visible || gHitW <= 1.0 || gHitH <= 1.0) {
        return NO;
    }
    NSRect wf = win.frame;
    double topExtra = gHitY <= 2.0 ? 6.0 : 0.0;
    NSRect hitScreen = NSMakeRect(
        wf.origin.x + gHitX,
        NSMaxY(wf) - gHitY - gHitH,
        gHitW,
        gHitH + topExtra
    );
    return NSPointInRect(mouseScreen, hitScreen);
}

static void keylineReleaseBackgroundCursorProperty(void) {
    if (!gEnabledBackgroundCursor) return;
    if (CGSMainConnectionID && CGSSetConnectionProperty) {
        int connection = CGSMainConnectionID();
        CGSSetConnectionProperty(connection, connection, CFSTR("SetsCursorInBackground"), kCFBooleanFalse);
    }
    gEnabledBackgroundCursor = NO;
}

static void keylineSyncIslandCursor(void) {
    NSWindow *win = gIslandWindow;
    BOOL appActive = [NSApp isActive];
    if (appActive) {
        keylineReleaseBackgroundCursorProperty();
    }
    BOOL wantOverride = gMouseInside
        && gPointerInteractive
        && win != nil
        && win.visible
        && (!appActive || !win.isKeyWindow);

    if (!wantOverride) {
        if (gCursorOverridden) {
            if (NSCursor.currentCursor == NSCursor.pointingHandCursor) {
                if (gPreviousCursor) {
                    [gPreviousCursor set];
                } else {
                    [[NSCursor arrowCursor] set];
                }
            }
            keylineReleaseBackgroundCursorProperty();
            gPreviousCursor = nil;
            gCursorOverridden = NO;
        }
        return;
    }

    if (!appActive) {
        if (!CGSMainConnectionID || !CGSCopyConnectionProperty || !CGSSetConnectionProperty) return;
        int connection = CGSMainConnectionID();
        CFStringRef key = CFSTR("SetsCursorInBackground");
        CFTypeRef value = NULL;
        CGSCopyConnectionProperty(connection, connection, key, &value);
        BOOL alreadyEnabled = value && CFEqual(value, kCFBooleanTrue);
        if (value) CFRelease(value);
        if (!alreadyEnabled) {
            if (CGSSetConnectionProperty(connection, connection, key, kCFBooleanTrue) != kCGErrorSuccess) {
                return;
            }
            gEnabledBackgroundCursor = YES;
        }
    }
    if (!gCursorOverridden) {
        gPreviousCursor = NSCursor.currentCursor;
    }
    [NSCursor.pointingHandCursor set];
    gCursorOverridden = YES;
}

static void keylineEmitPointerIfNeeded(BOOL inside, double localX, double localY, BOOL forceSync) {
    if (!gPointerCallback) return;
    if (!inside) {
        if (gLastPointerInside || forceSync) {
            gLastPointerInside = NO;
            gLastPointerX = -10000.0;
            gLastPointerY = -10000.0;
            gPointerCallback(0, -1.0, -1.0);
        }
        return;
    }
    BOOL movedEnough = !gLastPointerInside
        || forceSync
        || fabs(localX - gLastPointerX) >= 0.75
        || fabs(localY - gLastPointerY) >= 0.75;
    if (movedEnough) {
        gLastPointerInside = YES;
        gLastPointerX = localX;
        gLastPointerY = localY;
        gPointerCallback(1, localX, localY);
    }
}

static void keylineUpdateIslandHitState(BOOL forceSync) {
    NSWindow *win = gIslandWindow;
    if (!win || !win.visible) {
        gPointerDownInside = NO;
        gPointerInteractive = NO;
        if (gMouseInside) {
            gMouseInside = NO;
            if (gHoverCallback) gHoverCallback(0);
        }
        keylineEmitPointerIfNeeded(NO, -1.0, -1.0, NO);
        keylineSyncIslandCursor();
        return;
    }

    NSPoint mouse = [NSEvent mouseLocation];
    BOOL inside = keylinePointInIslandHitRect(mouse);
    BOOL shouldReceiveMouse = inside || gPointerDownInside;
    BOOL targetIgnores = !shouldReceiveMouse;

    if (forceSync || win.ignoresMouseEvents != targetIgnores) {
        win.ignoresMouseEvents = targetIgnores;
    }
    if (inside != gMouseInside) {
        gMouseInside = inside;
        if (!inside) {
            gPointerInteractive = NO;
        }
        if (gHoverCallback) gHoverCallback(inside ? 1 : 0);
    }
    if (inside) {
        NSRect wf = win.frame;
        double localX = mouse.x - wf.origin.x;
        double localY = MAX(0.0, NSMaxY(wf) - mouse.y);
        keylineEmitPointerIfNeeded(YES, localX, localY, forceSync);
    } else {
        keylineEmitPointerIfNeeded(NO, -1.0, -1.0, NO);
    }
    keylineSyncIslandCursor();
}

static void keylineAnchorWindowToScreen(NSWindow *win, NSScreen *screen) {
    if (!win || !screen) return;
    NSRect frame = screen.frame;
    double reqW = gRequestedStageW > 100.0 ? gRequestedStageW : win.frame.size.width;
    double reqH = gRequestedStageH >= 22.0 ? gRequestedStageH : win.frame.size.height;
    double clampedW = MAX(160.0, MIN(reqW, frame.size.width - 16.0));
    double clampedH = MAX(22.0, MIN(reqH, frame.size.height - 24.0));
    double originX = frame.origin.x + floor((frame.size.width - clampedW) / 2.0);
    double topY = NSMaxY(frame) - MAX(0.0, gRequestedTopOffset);
    double originY = topY - clampedH;

    // Keep the horizontal hit-rect centered atomically across compact <-> expanded stage resizes
    // so screen-space hit bounds never shift by even 1px and never emit a false hover-out.
    if (gHitW > 1.0) {
        double effHitW = MIN(gHitW, clampedW);
        gHitX = MAX(0.0, floor((clampedW - effHitW) / 2.0));
    }

    win.level = NSMainMenuWindowLevel + 3;
    [win setFrame:NSMakeRect(originX, originY, clampedW, clampedH) display:YES animate:NO];
    gActiveDisplayId = keylineDisplayIdForScreen(screen);
    gActiveScreenFrame = frame;
}

static void keylineSyncIslandScreenIfNeeded(BOOL forceReposition) {
    NSWindow *win = gIslandWindow;
    if (!win || !win.visible) return;
    // Never yank the island onto another monitor while expanded, pinned, or mid-drag.
    // Once collapsed, keyline_island_set_hit_rect immediately re-runs this check to follow the cursor.
    if (!forceReposition && (gPointerDownInside || gIslandExpanded)) {
        return;
    }
    NSScreen *target = keylineResolveIslandScreen(gFollowCursorDisplay ? 1 : 0);
    if (!target) return;
    uint32_t targetId = keylineDisplayIdForScreen(target);
    NSRect targetFrame = target.frame;
    BOOL sameDisplay = (targetId != 0 && targetId == gActiveDisplayId)
        && NSEqualRects(targetFrame, gActiveScreenFrame);
    if (!forceReposition && sameDisplay) {
        return;
    }
    keylineAnchorWindowToScreen(win, target);
    keylineUpdateIslandHitState(YES);
    if (gScreenChangedCallback) {
        gScreenChangedCallback(gFollowCursorDisplay ? 1 : 0);
    }
}

static void keylineEnsureMouseMonitorsInstalled(void) {
    if (!gGlobalMouseMonitor) {
        NSEventMask globalMask = NSEventMaskMouseMoved
            | NSEventMaskLeftMouseDragged
            | NSEventMaskLeftMouseDown
            | NSEventMaskRightMouseDown
            | NSEventMaskLeftMouseUp;
        gGlobalMouseMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:globalMask handler:^(NSEvent *event) {
            NSEventType type = event.type;
            if (type == NSEventTypeLeftMouseUp) {
                gPointerDownInside = NO;
                if (gFollowCursorDisplay) keylineSyncIslandScreenIfNeeded(NO);
                keylineUpdateIslandHitState(NO);
                return;
            }
            if (gFollowCursorDisplay && type == NSEventTypeMouseMoved) {
                keylineSyncIslandScreenIfNeeded(NO);
            }
            keylineUpdateIslandHitState(NO);
            if (type == NSEventTypeLeftMouseDown && !gIslandExpanded && gMouseInside) {
                if (gClickExpandCallback) gClickExpandCallback();
            } else if ((type == NSEventTypeLeftMouseDown || type == NSEventTypeRightMouseDown)
                && gIslandExpanded
                && !gMouseInside) {
                if (gOutsideClickCallback) gOutsideClickCallback();
            }
        }];
    }
    if (!gLocalMouseMonitor) {
        NSEventMask localMask = NSEventMaskMouseMoved
            | NSEventMaskLeftMouseDragged
            | NSEventMaskLeftMouseDown
            | NSEventMaskRightMouseDown
            | NSEventMaskLeftMouseUp;
        gLocalMouseMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:localMask handler:^NSEvent *(NSEvent *event) {
            NSEventType type = event.type;
            if (type == NSEventTypeLeftMouseUp) {
                gPointerDownInside = NO;
                if (gFollowCursorDisplay) keylineSyncIslandScreenIfNeeded(NO);
                keylineUpdateIslandHitState(NO);
                return event;
            }
            if (type == NSEventTypeLeftMouseDown || type == NSEventTypeRightMouseDown) {
                BOOL inside = keylinePointInIslandHitRect([NSEvent mouseLocation]);
                if (type == NSEventTypeLeftMouseDown) {
                    gPointerDownInside = inside;
                }
                keylineUpdateIslandHitState(NO);
                if (type == NSEventTypeLeftMouseDown && inside && !gIslandExpanded) {
                    if (gClickExpandCallback) gClickExpandCallback();
                } else if (gIslandExpanded && !inside) {
                    if (gOutsideClickCallback) gOutsideClickCallback();
                }
                return event;
            }
            if (gFollowCursorDisplay && type == NSEventTypeMouseMoved) {
                keylineSyncIslandScreenIfNeeded(NO);
            }
            keylineUpdateIslandHitState(NO);
            return event;
        }];
    }
    if (!gAppActiveObserver) {
        gAppActiveObserver = [[NSNotificationCenter defaultCenter]
            addObserverForName:NSApplicationDidBecomeActiveNotification
            object:nil
            queue:[NSOperationQueue mainQueue]
            usingBlock:^(__unused NSNotification *note) {
                keylineSyncIslandCursor();
            }];
    }
    if (!gAppResignObserver) {
        gAppResignObserver = [[NSNotificationCenter defaultCenter]
            addObserverForName:NSApplicationDidResignActiveNotification
            object:nil
            queue:[NSOperationQueue mainQueue]
            usingBlock:^(__unused NSNotification *note) {
                keylineSyncIslandCursor();
            }];
    }
    if (!gScreenParamsObserver) {
        gScreenParamsObserver = [[NSNotificationCenter defaultCenter]
            addObserverForName:NSApplicationDidChangeScreenParametersNotification
            object:nil
            queue:[NSOperationQueue mainQueue]
            usingBlock:^(__unused NSNotification *note) {
                keylineSyncIslandScreenIfNeeded(YES);
            }];
    }
}

void keyline_island_set_callbacks(
    KeylineIslandHoverCallback hover_cb,
    KeylineIslandPointerCallback pointer_cb,
    KeylineIslandOutsideClickCallback outside_click_cb,
    KeylineIslandClickExpandCallback click_expand_cb,
    KeylineIslandScreenChangedCallback screen_changed_cb
) {
    gHoverCallback = hover_cb;
    gPointerCallback = pointer_cb;
    gOutsideClickCallback = outside_click_cb;
    gClickExpandCallback = click_expand_cb;
    gScreenChangedCallback = screen_changed_cb;
}

void keyline_island_set_pointer_cursor(int interactive) {
    gPointerInteractive = interactive != 0;
    keylineSyncIslandCursor();
}

void keyline_island_set_follow_cursor(void *ns_window_ptr, int follow_cursor) {
    if (ns_window_ptr) {
        gIslandWindow = (__bridge NSWindow *)ns_window_ptr;
    }
    gFollowCursorDisplay = follow_cursor != 0;
    keylineSyncIslandScreenIfNeeded(YES);
}

void keyline_island_configure_window(void *ns_window_ptr) {
    if (!ns_window_ptr) return;
    NSWindow *win = (__bridge NSWindow *)ns_window_ptr;
    gIslandWindow = win;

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
    win.acceptsMouseMovedEvents = YES;
    win.ignoresMouseEvents = YES;

    keylineInstallAcceptsFirstMouseForViewTree(win.contentView);
    keylineEnsureMouseMonitorsInstalled();
    keylineUpdateIslandHitState(YES);
}

void keyline_island_set_hit_rect(
    void *ns_window_ptr,
    double x,
    double y,
    double w,
    double h,
    int expanded
) {
    if (ns_window_ptr) {
        gIslandWindow = (__bridge NSWindow *)ns_window_ptr;
        keylineInstallAcceptsFirstMouseForViewTree(gIslandWindow.contentView);
    }
    gHitX = x;
    gHitY = y;
    gHitW = MAX(0.0, w);
    gHitH = MAX(0.0, h);
    gIslandExpanded = expanded != 0;
    if (!gIslandExpanded && gFollowCursorDisplay) {
        keylineSyncIslandScreenIfNeeded(NO);
    }
    keylineUpdateIslandHitState(YES);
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
    double statusThickness = [NSStatusBar systemStatusBar].thickness;
    double exactBarH = topInset > 0.5 ? topInset : (statusThickness > 0.5 ? statusThickness : 24.0);
    double backingScale = screen.backingScaleFactor > 0.0 ? screen.backingScaleFactor : 2.0;

    int detectedNotch = 0;
    double detectedNotchW = 0.0;
    double detectedNotchH = exactBarH;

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
            exactBarH = topInset > 0.5 ? topInset : safe.top;
        }
    }

    if (screen_x) *screen_x = frame.origin.x;
    if (screen_y) *screen_y = frame.origin.y;
    if (screen_w) *screen_w = frame.size.width;
    if (screen_h) *screen_h = frame.size.height;
    if (menu_bar_h) *menu_bar_h = exactBarH;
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
    gIslandWindow = win;
    gFollowCursorDisplay = follow_cursor != 0;
    gRequestedStageW = width;
    gRequestedStageH = height;
    gRequestedTopOffset = MAX(0.0, top_offset);

    NSScreen *screen = keylineResolveIslandScreen(follow_cursor);
    if (!screen) return 0;
    keylineAnchorWindowToScreen(win, screen);
    keylineUpdateIslandHitState(YES);
    return 1;
}
