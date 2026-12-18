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
typedef void (*KeylineIslandHoverExpandCallback)(void);
typedef void (*KeylineIslandScreenChangedCallback)(int follow_cursor);

static NSColor *keylineToneColor(int tone) {
    switch (tone) {
        case 1: // ok
            return [NSColor colorWithSRGBRed:48.0 / 255.0 green:209.0 / 255.0 blue:88.0 / 255.0 alpha:1.0];
        case 2: // accent
            return [NSColor colorWithSRGBRed:10.0 / 255.0 green:132.0 / 255.0 blue:255.0 / 255.0 alpha:1.0];
        case 3: // warn
            return [NSColor colorWithSRGBRed:255.0 / 255.0 green:159.0 / 255.0 blue:10.0 / 255.0 alpha:1.0];
        case 4: // danger
            return [NSColor colorWithSRGBRed:255.0 / 255.0 green:69.0 / 255.0 blue:58.0 / 255.0 alpha:1.0];
        default: // neutral
            return [NSColor colorWithSRGBRed:156.0 / 255.0 green:163.0 / 255.0 blue:175.0 / 255.0 alpha:1.0];
    }
}

static NSColor *keylineToneTextColor(int tone) {
    switch (tone) {
        case 1:
            return [NSColor colorWithSRGBRed:48.0 / 255.0 green:209.0 / 255.0 blue:88.0 / 255.0 alpha:1.0];
        case 2:
            return [NSColor colorWithSRGBRed:100.0 / 255.0 green:210.0 / 255.0 blue:255.0 / 255.0 alpha:1.0];
        case 3:
            return [NSColor colorWithSRGBRed:255.0 / 255.0 green:214.0 / 255.0 blue:10.0 / 255.0 alpha:1.0];
        case 4:
            return [NSColor colorWithSRGBRed:255.0 / 255.0 green:105.0 / 255.0 blue:97.0 / 255.0 alpha:1.0];
        default:
            return [NSColor colorWithSRGBRed:245.0 / 255.0 green:247.0 / 255.0 blue:250.0 / 255.0 alpha:0.92];
    }
}

@interface KeylineIslandPillView : NSView
@property (nonatomic, assign) double pillWidth;
@property (nonatomic, assign) double barHeight;
@property (nonatomic, assign) double earRadius;
@property (nonatomic, assign) int leftTone;
@property (nonatomic, copy) NSString *leftText;
@property (nonatomic, assign) int rightTone;
@property (nonatomic, copy) NSString *rightText;
@property (nonatomic, assign) double rightPercent;
@end

@implementation KeylineIslandPillView

- (BOOL)isFlipped {
    return YES;
}

- (BOOL)isOpaque {
    return NO;
}

- (void)drawRect:(NSRect)dirtyRect {
    (void)dirtyRect;
    CGContextRef ctx = [[NSGraphicsContext currentContext] CGContext];
    if (!ctx) return;

    CGContextClearRect(ctx, self.bounds);
    double w = self.bounds.size.width;
    double h = self.bounds.size.height;
    if (w < 20.0 || h < 12.0) return;

    double earR = MAX(6.0, MIN(self.earRadius > 0.5 ? self.earRadius : 10.0, h * 0.55));
    double bodyX = earR;
    double bodyW = MAX(40.0, w - earR * 2.0);
    double cornerR = MIN(13.0, MIN(h - 1.0, bodyW * 0.25));

    // Seamless pure hardware-black pill + concave outward-flaring top ears
    CGContextSaveGState(ctx);
    CGContextSetRGBFillColor(ctx, 0.0, 0.0, 0.0, 1.0);

    // Left concave ear (overlaps body by 0.5px to eliminate hairline AA seam)
    CGMutablePathRef leftEar = CGPathCreateMutable();
    CGPathMoveToPoint(leftEar, NULL, 0.0, 0.0);
    CGPathAddLineToPoint(leftEar, NULL, earR + 0.5, 0.0);
    CGPathAddLineToPoint(leftEar, NULL, earR + 0.5, earR);
    CGPathAddLineToPoint(leftEar, NULL, earR, earR);
    CGPathAddArc(leftEar, NULL, 0.0, earR, earR, 0.0, -M_PI_2, true);
    CGPathCloseSubpath(leftEar);
    CGContextAddPath(ctx, leftEar);
    CGContextFillPath(ctx);
    CGPathRelease(leftEar);

    // Right concave ear
    double rightStart = bodyX + bodyW;
    CGMutablePathRef rightEar = CGPathCreateMutable();
    CGPathMoveToPoint(rightEar, NULL, rightStart - 0.5, 0.0);
    CGPathAddLineToPoint(rightEar, NULL, rightStart + earR, 0.0);
    CGPathAddArc(rightEar, NULL, rightStart + earR, earR, earR, -M_PI_2, M_PI, true);
    CGPathAddLineToPoint(rightEar, NULL, rightStart - 0.5, earR);
    CGPathCloseSubpath(rightEar);
    CGContextAddPath(ctx, rightEar);
    CGContextFillPath(ctx);
    CGPathRelease(rightEar);

    // Flat-top, rounded-bottom pill body
    CGMutablePathRef body = CGPathCreateMutable();
    CGPathMoveToPoint(body, NULL, bodyX, 0.0);
    CGPathAddLineToPoint(body, NULL, bodyX + bodyW, 0.0);
    CGPathAddLineToPoint(body, NULL, bodyX + bodyW, h - cornerR);
    CGPathAddArc(body, NULL, bodyX + bodyW - cornerR, h - cornerR, cornerR, 0.0, M_PI_2, false);
    CGPathAddLineToPoint(body, NULL, bodyX + cornerR, h);
    CGPathAddArc(body, NULL, bodyX + cornerR, h - cornerR, cornerR, M_PI_2, M_PI, false);
    CGPathCloseSubpath(body);
    CGContextAddPath(ctx, body);
    CGContextFillPath(ctx);
    CGPathRelease(body);
    CGContextRestoreGState(ctx);

    double cy = h * 0.5;

    // Left wing: glowing status dot + label
    NSColor *dotColor = keylineToneColor(self.leftTone);
    double dotCx = bodyX + 15.5;
    CGContextSaveGState(ctx);
    CGContextSetFillColorWithColor(ctx, [dotColor colorWithAlphaComponent:0.26].CGColor);
    CGContextFillEllipseInRect(ctx, CGRectMake(dotCx - 5.5, cy - 5.5, 11.0, 11.0));
    CGContextSetFillColorWithColor(ctx, dotColor.CGColor);
    CGContextFillEllipseInRect(ctx, CGRectMake(dotCx - 3.2, cy - 3.2, 6.4, 6.4));
    CGContextRestoreGState(ctx);

    if (self.leftText.length > 0) {
        NSFont *leftFont = [NSFont systemFontOfSize:11.0 weight:NSFontWeightMedium];
        BOOL isIdleBrand = (self.leftTone == 1 && [self.leftText isEqualToString:@"Keyline"]);
        NSDictionary *attrs = @{
            NSFontAttributeName: leftFont,
            NSForegroundColorAttributeName: isIdleBrand ? keylineToneTextColor(0) : keylineToneTextColor(self.leftTone),
        };
        NSSize ts = [self.leftText sizeWithAttributes:attrs];
        double maxTextW = MAX(24.0, bodyW * 0.44 - 16.0);
        NSRect textRect = NSMakeRect(dotCx + 7.5, floor(cy - ts.height * 0.5) - 0.5, MIN(ts.width + 1.0, maxTextW), ts.height);
        [self.leftText drawWithRect:textRect
                            options:NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingTruncatesLastVisibleLine
                         attributes:attrs];
    }

    // Right wing: optional mini progress ring + tabular value
    double rightCursor = bodyX + bodyW - 12.0;
    if (self.rightText.length > 0) {
        NSFont *rightFont = [NSFont monospacedDigitSystemFontOfSize:11.0 weight:NSFontWeightMedium];
        NSDictionary *attrs = @{
            NSFontAttributeName: rightFont,
            NSForegroundColorAttributeName: keylineToneTextColor(self.rightTone),
        };
        NSSize ts = [self.rightText sizeWithAttributes:attrs];
        double drawW = MIN(ts.width + 1.0, MAX(24.0, bodyW * 0.42));
        rightCursor -= drawW;
        NSRect textRect = NSMakeRect(rightCursor, floor(cy - ts.height * 0.5) - 0.5, drawW, ts.height);
        [self.rightText drawWithRect:textRect
                             options:NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingTruncatesLastVisibleLine
                          attributes:attrs];
    }

    if (self.rightPercent >= 0.0) {
        double pct = MAX(0.0, MIN(100.0, self.rightPercent));
        double visualPct = pct > 0.0 ? MAX(8.0, pct) : 0.0;
        double ringR = 5.2;
        double ringCx = rightCursor - 5.0 - ringR;
        NSColor *ringColor = keylineToneColor(self.rightTone);

        CGContextSaveGState(ctx);
        CGContextSetLineWidth(ctx, 2.0);
        CGContextSetLineCap(ctx, kCGLineCapRound);
        CGContextSetStrokeColorWithColor(ctx, [ringColor colorWithAlphaComponent:0.22].CGColor);
        CGContextAddArc(ctx, ringCx, cy, ringR, 0.0, M_PI * 2.0, false);
        CGContextStrokePath(ctx);

        if (visualPct > 0.0) {
            CGContextSetStrokeColorWithColor(ctx, ringColor.CGColor);
            double startAngle = -M_PI_2;
            double endAngle = startAngle + (M_PI * 2.0 * (visualPct / 100.0));
            CGContextAddArc(ctx, ringCx, cy, ringR, startAngle, endAngle, false);
            CGContextStrokePath(ctx);
        }
        CGContextRestoreGState(ctx);
    }
}

@end

// Global Dynamic Island native state (all access on AppKit main thread)
static __weak NSWindow *gIslandWindow = nil;
static NSWindow *gPillWindow = nil;
static KeylineIslandPillView *gPillView = nil;
static BOOL gIslandEnabled = NO;
static BOOL gStageActive = NO;
static uint64_t gStageToken = 0;
static uint64_t gHoverTimerToken = 0;

static double gHitX = 0.0;
static double gHitY = 0.0;
static double gHitW = 240.0;
static double gHitH = 24.0;
static double gRequestedStageW = 632.0;
static double gRequestedStageH = 660.0;
static double gRequestedTopOffset = 0.0;
static double gPillWidth = 220.0;
static double gPillBarH = 25.0;
static double gPillEarR = 10.0;

static BOOL gFollowCursorDisplay = NO;
static BOOL gHoverToExpand = YES;
static int gHoverDelayMs = 220;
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
static KeylineIslandHoverExpandCallback gHoverExpandCallback = NULL;
static KeylineIslandScreenChangedCallback gScreenChangedCallback = NULL;

static NSMutableDictionary<NSString *, NSValue *> *gOrigAcceptsFirstMouseMap = nil;

static void keylineUpdateIslandHitState(BOOL forceSync);
void keyline_island_set_stage_active(void *ns_window_ptr, int mode);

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

static double keylineToEven(double val) {
    long rounded = (long)ceil(val);
    if (rounded % 2 != 0) rounded += 1;
    return (double)rounded;
}

static void keylineEnsurePillWindow(void) {
    if (gPillWindow) return;
    NSRect initFrame = NSMakeRect(0.0, 0.0, 240.0, 25.0);
    gPillWindow = [[NSWindow alloc] initWithContentRect:initFrame
                                              styleMask:NSWindowStyleMaskBorderless
                                                backing:NSBackingStoreBuffered
                                                  defer:NO];
    gPillWindow.releasedWhenClosed = NO;
    gPillWindow.opaque = NO;
    gPillWindow.backgroundColor = [NSColor clearColor];
    gPillWindow.hasShadow = NO;
    gPillWindow.hidesOnDeactivate = NO;
    gPillWindow.excludedFromWindowsMenu = YES;
    gPillWindow.movableByWindowBackground = NO;
    gPillWindow.ignoresMouseEvents = YES;
    gPillWindow.level = NSMainMenuWindowLevel + 3;
    gPillWindow.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces
        | NSWindowCollectionBehaviorFullScreenAuxiliary
        | NSWindowCollectionBehaviorStationary
        | NSWindowCollectionBehaviorIgnoresCycle;

    gPillView = [[KeylineIslandPillView alloc] initWithFrame:NSMakeRect(0.0, 0.0, 240.0, 25.0)];
    gPillView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    gPillView.pillWidth = gPillWidth;
    gPillView.barHeight = gPillBarH;
    gPillView.earRadius = gPillEarR;
    gPillView.leftTone = 1;
    gPillView.leftText = @"Keyline";
    gPillView.rightTone = 0;
    gPillView.rightText = @"";
    gPillView.rightPercent = -1.0;
    gPillWindow.contentView = gPillView;
}

static void keylineAnchorPillToScreen(NSScreen *screen) {
    if (!screen) return;
    keylineEnsurePillWindow();
    NSRect frame = screen.frame;
    double totalW = keylineToEven(MAX(160.0, MIN(gPillWidth + gPillEarR * 2.0, frame.size.width - 16.0)));
    double totalH = MAX(22.0, MIN(gPillBarH, 48.0));
    double originX = frame.origin.x + floor((frame.size.width - totalW) / 2.0);
    double originY = NSMaxY(frame) - totalH;
    gPillWindow.level = NSMainMenuWindowLevel + 3;
    [gPillWindow setFrame:NSMakeRect(originX, originY, totalW, totalH) display:YES animate:NO];
    gPillView.frame = NSMakeRect(0.0, 0.0, totalW, totalH);
    gPillView.pillWidth = totalW - gPillEarR * 2.0;
    gPillView.barHeight = totalH;
    gPillView.earRadius = gPillEarR;
    [gPillView setNeedsDisplay:YES];
}

static void keylineAnchorStageToScreen(NSWindow *win, NSScreen *screen) {
    if (!win || !screen) return;
    NSRect frame = screen.frame;
    double reqW = gRequestedStageW > 100.0 ? gRequestedStageW : win.frame.size.width;
    double reqH = gRequestedStageH >= 120.0 ? gRequestedStageH : win.frame.size.height;
    double clampedW = keylineToEven(MAX(360.0, MIN(reqW, frame.size.width - 16.0)));
    double clampedH = MAX(240.0, MIN(reqH, frame.size.height - 24.0));
    double originX = frame.origin.x + floor((frame.size.width - clampedW) / 2.0);
    double topY = NSMaxY(frame) - MAX(0.0, gRequestedTopOffset);
    double originY = topY - clampedH;

    if (gHitW > 1.0) {
        double effHitW = MIN(gHitW, clampedW);
        gHitX = MAX(0.0, floor((clampedW - effHitW) / 2.0));
    }

    win.level = NSMainMenuWindowLevel + 4;
    NSRect targetFrame = NSMakeRect(originX, originY, clampedW, clampedH);
    if (!NSEqualRects(win.frame, targetFrame)) {
        [win setFrame:targetFrame display:YES animate:NO];
    }
}

static void keylineAnchorBothToScreen(NSScreen *screen) {
    if (!screen) return;
    keylineAnchorPillToScreen(screen);
    if (gIslandWindow) {
        keylineAnchorStageToScreen(gIslandWindow, screen);
    }
    gActiveDisplayId = keylineDisplayIdForScreen(screen);
    gActiveScreenFrame = screen.frame;
}

static BOOL keylinePointInIslandHitRect(NSPoint mouseScreen) {
    if (!gIslandEnabled) return NO;
    if (!gStageActive) {
        if (!gPillWindow || !gPillWindow.visible) return NO;
        NSRect pf = gPillWindow.frame;
        NSRect hitScreen = NSMakeRect(pf.origin.x, pf.origin.y, pf.size.width, pf.size.height + 6.0);
        return NSPointInRect(mouseScreen, hitScreen);
    }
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
    BOOL overCompactPill = !gStageActive && gIslandEnabled && gMouseInside && gPillWindow != nil && gPillWindow.visible;
    BOOL overActiveStageBtn = gStageActive
        && gMouseInside
        && gPointerInteractive
        && win != nil
        && win.visible
        && (!appActive || !win.isKeyWindow);
    BOOL wantOverride = overCompactPill || overActiveStageBtn;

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

static void keylineScheduleNativeHoverExpandIfNeeded(void) {
    if (!gIslandEnabled || gStageActive || !gHoverToExpand || !gMouseInside) return;
    uint64_t tok = ++gHoverTimerToken;
    int delayMs = MAX(60, MIN(gHoverDelayMs, 1500));
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)delayMs * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        if (tok != gHoverTimerToken || !gMouseInside || gStageActive || !gIslandEnabled) return;
        // Order fixed-size WKWebView stage directly above the native pill BEFORE notifying JS -> ZERO blink & ZERO throttle!
        keyline_island_set_stage_active(NULL, 1);
        if (gHoverExpandCallback) {
            gHoverExpandCallback();
        }
    });
}

static void keylineUpdateIslandHitState(BOOL forceSync) {
    NSWindow *win = gIslandWindow;
    if (!gIslandEnabled || (!gStageActive && (!gPillWindow || !gPillWindow.visible)) || (gStageActive && (!win || !win.visible))) {
        gPointerDownInside = NO;
        gPointerInteractive = NO;
        ++gHoverTimerToken;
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

    if (gStageActive && win) {
        BOOL shouldReceiveMouse = inside || gPointerDownInside;
        BOOL targetIgnores = !shouldReceiveMouse;
        if (forceSync || win.ignoresMouseEvents != targetIgnores) {
            win.ignoresMouseEvents = targetIgnores;
        }
    }

    if (inside != gMouseInside) {
        gMouseInside = inside;
        if (!inside) {
            gPointerInteractive = NO;
            ++gHoverTimerToken;
        } else if (!gStageActive) {
            keylineScheduleNativeHoverExpandIfNeeded();
        }
        if (gHoverCallback) gHoverCallback(inside ? 1 : 0);
    }

    if (gStageActive && inside && win) {
        NSRect wf = win.frame;
        double localX = mouse.x - wf.origin.x;
        double localY = MAX(0.0, NSMaxY(wf) - mouse.y);
        keylineEmitPointerIfNeeded(YES, localX, localY, forceSync);
    } else {
        keylineEmitPointerIfNeeded(NO, -1.0, -1.0, NO);
    }
    keylineSyncIslandCursor();
}

static void keylineSyncIslandScreenIfNeeded(BOOL forceReposition) {
    if (!gIslandEnabled) return;
    // Never yank the island onto another monitor while expanded, pinned, or mid-drag.
    if (!forceReposition && (gPointerDownInside || gIslandExpanded || gStageActive)) {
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
    keylineAnchorBothToScreen(target);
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
            if (type == NSEventTypeLeftMouseDown && !gStageActive && !gIslandExpanded && gMouseInside && gIslandEnabled) {
                ++gHoverTimerToken;
                keyline_island_set_stage_active(NULL, 1);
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
                if (type == NSEventTypeLeftMouseDown && inside && !gStageActive && !gIslandExpanded && gIslandEnabled) {
                    ++gHoverTimerToken;
                    keyline_island_set_stage_active(NULL, 1);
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
    KeylineIslandHoverExpandCallback hover_expand_cb,
    KeylineIslandScreenChangedCallback screen_changed_cb
) {
    gHoverCallback = hover_cb;
    gPointerCallback = pointer_cb;
    gOutsideClickCallback = outside_click_cb;
    gClickExpandCallback = click_expand_cb;
    gHoverExpandCallback = hover_expand_cb;
    gScreenChangedCallback = screen_changed_cb;
}

void keyline_island_set_pointer_cursor(int interactive) {
    gPointerInteractive = interactive != 0;
    keylineSyncIslandCursor();
}

void keyline_island_set_hover_config(int hover_to_expand, int hover_delay_ms) {
    gHoverToExpand = hover_to_expand != 0;
    gHoverDelayMs = MAX(60, MIN(hover_delay_ms, 1500));
    if (!gHoverToExpand) {
        ++gHoverTimerToken;
    }
}

void keyline_island_set_follow_cursor(void *ns_window_ptr, int follow_cursor) {
    if (ns_window_ptr) {
        gIslandWindow = (__bridge NSWindow *)ns_window_ptr;
    }
    gFollowCursorDisplay = follow_cursor != 0;
    keylineSyncIslandScreenIfNeeded(YES);
}

void keyline_island_set_enabled(void *ns_window_ptr, int enabled, int initial_boot) {
    if (ns_window_ptr) {
        gIslandWindow = (__bridge NSWindow *)ns_window_ptr;
    }
    ++gHoverTimerToken;
    ++gStageToken;
    gIslandEnabled = enabled != 0;
    if (!gIslandEnabled) {
        gStageActive = NO;
        gIslandExpanded = NO;
        gPointerDownInside = NO;
        gPointerInteractive = NO;
        if (gPillWindow) [gPillWindow orderOut:nil];
        if (gIslandWindow) [gIslandWindow orderOut:nil];
        keylineUpdateIslandHitState(YES);
        return;
    }

    NSScreen *screen = keylineResolveIslandScreen(gFollowCursorDisplay ? 1 : 0);
    if (screen) {
        keylineAnchorBothToScreen(screen);
    }
    keylineEnsurePillWindow();
    [gPillWindow orderFrontRegardless];

    if (initial_boot && gIslandWindow) {
        // On first WebView boot, briefly order in the fixed stage above the pill so WKWebView
        // immediately runs React mount & hydration, then JS swaps cleanly to rest mode.
        gStageActive = YES;
        double minHitW = keylineToEven(gPillWidth + gPillEarR * 2.0);
        gHitW = MAX(gHitW, minHitW);
        gHitH = MAX(gHitH, MAX(gPillBarH, 24.0));
        gHitY = 0.0;
        gHitX = MAX(0.0, floor((gIslandWindow.frame.size.width - gHitW) / 2.0));
        [gIslandWindow orderFrontRegardless];
    } else {
        gStageActive = NO;
        if (gIslandWindow) [gIslandWindow orderOut:nil];
    }
    keylineUpdateIslandHitState(YES);
}

void keyline_island_set_stage_active(void *ns_window_ptr, int mode) {
    if (ns_window_ptr) {
        gIslandWindow = (__bridge NSWindow *)ns_window_ptr;
    }
    if (!gIslandEnabled) return;

    if (mode == 2) {
        // Hide native pill underlay once WKWebView has started its CSS spring morph
        if (gStageActive && gPillWindow) {
            [gPillWindow orderOut:nil];
        }
        return;
    }

    if (mode == 1) {
        // Prepare expand/peek: order fixed-size WKWebView stage directly above the native pill
        // without resizing NSWindow -> 0 resize, 0 flash!
        ++gStageToken;
        gStageActive = YES;
        NSScreen *screen = keylineResolveIslandScreen(gFollowCursorDisplay ? 1 : 0);
        if (screen && gIslandWindow) {
            keylineAnchorStageToScreen(gIslandWindow, screen);
        }
        if (gIslandWindow) {
            // Keep at least the compact pill hit-rect active on frame 0 so gMouseInside never flickers NO.
            double minHitW = keylineToEven(gPillWidth + gPillEarR * 2.0);
            double minHitH = MAX(gPillBarH, 24.0);
            if (gHitW < minHitW) {
                gHitW = minHitW;
                gHitX = MAX(0.0, floor((gIslandWindow.frame.size.width - gHitW) / 2.0));
            }
            if (gHitH < minHitH) {
                gHitH = minHitH;
            }
            gHitY = 0.0;
            gIslandWindow.level = NSMainMenuWindowLevel + 4;
            [gIslandWindow orderFrontRegardless];
        }
        keylineUpdateIslandHitState(YES);
        return;
    }

    // mode == 0: Rest collapsed state -> show native tiny pill FIRST, then orderOut fixed WKWebView
    // after 1 frame overlap so WindowServer never blinks AND screenshot tools see ZERO large box!
    uint64_t tok = ++gStageToken;
    gStageActive = NO;
    gIslandExpanded = NO;
    gPointerInteractive = NO;
    NSScreen *screen = keylineResolveIslandScreen(gFollowCursorDisplay ? 1 : 0);
    if (screen) {
        keylineAnchorPillToScreen(screen);
    }
    keylineEnsurePillWindow();
    [gPillWindow orderFrontRegardless];
    [gPillWindow displayIfNeeded];
    keylineUpdateIslandHitState(YES);

    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(28 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
        if (tok != gStageToken || gStageActive) return;
        if (gIslandWindow) {
            [gIslandWindow orderOut:nil];
        }
        if (gFollowCursorDisplay) {
            keylineSyncIslandScreenIfNeeded(NO);
        }
        keylineUpdateIslandHitState(YES);
    });
}

void keyline_island_sync_pill(
    double pill_width,
    double bar_height,
    int left_tone,
    const char *left_text,
    int right_tone,
    const char *right_text,
    double right_percent
) {
    gPillWidth = MAX(140.0, MIN(pill_width, 520.0));
    gPillBarH = MAX(22.0, MIN(bar_height, 48.0));
    keylineEnsurePillWindow();
    gPillView.leftTone = left_tone;
    gPillView.leftText = left_text ? [NSString stringWithUTF8String:left_text] : @"";
    gPillView.rightTone = right_tone;
    gPillView.rightText = right_text ? [NSString stringWithUTF8String:right_text] : @"";
    gPillView.rightPercent = right_percent;

    NSScreen *screen = keylineResolveIslandScreen(gFollowCursorDisplay ? 1 : 0);
    if (screen) {
        keylineAnchorPillToScreen(screen);
    } else {
        [gPillView setNeedsDisplay:YES];
    }
    if (!gStageActive) {
        keylineUpdateIslandHitState(NO);
    }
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
    win.level = NSMainMenuWindowLevel + 4;
    win.opaque = NO;
    win.backgroundColor = [NSColor clearColor];
    win.hasShadow = NO;
    win.hidesOnDeactivate = NO;
    win.excludedFromWindowsMenu = YES;
    win.movableByWindowBackground = NO;
    win.acceptsMouseMovedEvents = YES;
    win.ignoresMouseEvents = YES;

    keylineEnsurePillWindow();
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
    keylineAnchorBothToScreen(screen);
    keylineUpdateIslandHitState(YES);
    return 1;
}
