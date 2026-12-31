#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <QuartzCore/QuartzCore.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <dlfcn.h>
#import <math.h>
#import <stdatomic.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>

// Resolve the visible app behind the workspace on demand. This reads window
// order only, without recording a screen image or maintaining a focus history.
int32_t keyline_reference_app_pid(void) {
    @autoreleasepool {
        NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
            kCGNullWindowID));
        for (NSDictionary *window in windows) {
            pid_t pid = [window[(__bridge NSString *)kCGWindowOwnerPID] intValue];
            if (pid <= 0 || pid == NSProcessInfo.processInfo.processIdentifier ||
                [window[(__bridge NSString *)kCGWindowLayer] intValue] != 0 ||
                [window[(__bridge NSString *)kCGWindowAlpha] doubleValue] <= 0) continue;
            NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
            if (app && app.activationPolicy == NSApplicationActivationPolicyRegular) return pid;
        }
        return 0;
    }
}

// Non-activating NSPanel subclass is required on macOS so the screenshot overlay
// can float directly over native Full-Screen Spaces (including Keyline's own
// full-screen workspace and other full-screen apps) without being suppressed by
// WindowServer or triggering a Space switch.
@interface KeylineScreenshotPanel : NSPanel
@end

@implementation KeylineScreenshotPanel
- (BOOL)canBecomeKeyWindow {
    return YES;
}
- (BOOL)canBecomeMainWindow {
    return NO;
}
- (NSRect)constrainFrameRect:(NSRect)frameRect toScreen:(NSScreen *)screen {
    (void)screen;
    return frameRect;
}
@end

static NSLock *gShotLock = nil;
static CGImageRef gCapturedImage = NULL;
static double gCapturedLogicalW = 0.0;
static double gCapturedLogicalH = 0.0;
static KeylineScreenshotPanel *gShotPanel = nil;
static __weak NSWindow *gCarrierWindow = nil;
static __weak NSView *gBackdropView = nil;
static __weak NSView *gWebContentView = nil;
static atomic_int gShotVisible = 0;

static void keylineApplyScreenshotPanelAttrs(NSPanel *panel) {
    if (!panel) return;
    panel.releasedWhenClosed = NO;
    panel.opaque = NO;
    panel.backgroundColor = [NSColor clearColor];
    panel.hasShadow = NO;
    panel.animationBehavior = NSWindowAnimationBehaviorNone;
    panel.floatingPanel = YES;
    panel.becomesKeyOnlyIfNeeded = NO;
    panel.hidesOnDeactivate = NO;
    panel.worksWhenModal = YES;
    panel.excludedFromWindowsMenu = YES;
    panel.movableByWindowBackground = NO;
    panel.acceptsMouseMovedEvents = YES;
    // kCGPopUpMenuWindowLevel (101) + 1 covers menu bar (24), status items (25),
    // Dynamic Island (27/28), Dock (20), and full-screen titlebars cleanly.
    panel.level = 102;
    panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces
                             | NSWindowCollectionBehaviorFullScreenAuxiliary
                             | NSWindowCollectionBehaviorStationary
                             | NSWindowCollectionBehaviorIgnoresCycle;
}

static void keylineSilenceScreenshotCarrier(NSWindow *carrierWin) {
    if (!carrierWin || carrierWin == gShotPanel) return;
    carrierWin.excludedFromWindowsMenu = YES;
    carrierWin.ignoresMouseEvents = YES;
    carrierWin.alphaValue = 0.0;
    [carrierWin orderOut:nil];
}

static NSView *keylineFindFirstWebView(NSView *root) {
    if (!root) return nil;
    Class wkClass = NSClassFromString(@"WKWebView");
    if (wkClass && [root isKindOfClass:wkClass]) {
        return root;
    }
    for (NSView *sub in root.subviews) {
        NSView *found = keylineFindFirstWebView(sub);
        if (found) return found;
    }
    return nil;
}

static void ensureShotLock(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        gShotLock = [[NSLock alloc] init];
    });
}

static void storeCapturedImage(CGImageRef image, double logicalW, double logicalH) {
    ensureShotLock();
    [gShotLock lock];
    if (gCapturedImage) {
        CGImageRelease(gCapturedImage);
        gCapturedImage = NULL;
    }
    if (image) {
        gCapturedImage = CGImageRetain(image);
        gCapturedLogicalW = logicalW;
        gCapturedLogicalH = logicalH;
    } else {
        gCapturedLogicalW = 0.0;
        gCapturedLogicalH = 0.0;
    }
    [gShotLock unlock];
}

void keyline_screenshot_attach_backdrop(void *ns_window_ptr) {
    @autoreleasepool {
        if (!ns_window_ptr) return;
        NSWindow *carrierWin = (__bridge NSWindow *)ns_window_ptr;
        if (carrierWin == gShotPanel) {
            keylineApplyScreenshotPanelAttrs(gShotPanel);
            return;
        }
        if (gShotPanel && gCarrierWindow == carrierWin && gBackdropView != nil && gWebContentView != nil) {
            keylineApplyScreenshotPanelAttrs(gShotPanel);
            keylineSilenceScreenshotCarrier(carrierWin);
            return;
        }

        NSView *content = carrierWin.contentView;
        if (!content) return;
        NSRect bounds = content.bounds;
        if (bounds.size.width < 10.0 || bounds.size.height < 10.0) {
            bounds = NSMakeRect(0.0, 0.0, 800.0, 600.0);
        }

        if (!gShotPanel) {
            NSRect initFrame = carrierWin.frame;
            if (initFrame.size.width < 10.0 || initFrame.size.height < 10.0) {
                initFrame = NSMakeRect(0.0, 0.0, 800.0, 600.0);
            }
            gShotPanel = [[KeylineScreenshotPanel alloc] initWithContentRect:initFrame
                                                                   styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
                                                                     backing:NSBackingStoreBuffered
                                                                       defer:NO];
        }
        keylineApplyScreenshotPanelAttrs(gShotPanel);

        // Detach the Tauri WebView container from the plain NSWindow carrier before mounting
        // inside our non-activating NSPanel so AppKit transfers window ownership cleanly.
        NSView *placeholder = [[NSView alloc] initWithFrame:bounds];
        carrierWin.contentView = placeholder;
        keylineSilenceScreenshotCarrier(carrierWin);
        gCarrierWindow = carrierWin;

        NSAutoresizingMaskOptions resizing = NSViewWidthSizable | NSViewHeightSizable;

        NSView *shell = [[NSView alloc] initWithFrame:bounds];
        shell.wantsLayer = YES;
        shell.autoresizesSubviews = YES;
        shell.autoresizingMask = resizing;

        NSView *backdrop = [[NSView alloc] initWithFrame:bounds];
        backdrop.wantsLayer = YES;
        backdrop.layer.contentsGravity = kCAGravityResize;
        backdrop.layer.opaque = YES;
        backdrop.autoresizingMask = resizing;
        backdrop.hidden = YES;

        content.frame = bounds;
        content.autoresizingMask = resizing;

        [shell addSubview:backdrop];
        [shell addSubview:content];
        gShotPanel.contentView = shell;
        [gShotPanel orderOut:nil];
        atomic_store(&gShotVisible, 0);

        gBackdropView = backdrop;
        gWebContentView = content;
    }
}

int keyline_screenshot_cursor_screen(
    double *cocoa_x,
    double *cocoa_y,
    double *quartz_x,
    double *quartz_y,
    double *width,
    double *height,
    double *scale,
    uint32_t *display_id
) {
    @autoreleasepool {
        NSArray<NSScreen *> *screens = [NSScreen screens];
        if (screens.count == 0) return 0;
        NSPoint cursor = [NSEvent mouseLocation];
        NSScreen *chosen = nil;
        for (NSScreen *screen in screens) {
            NSRect f = screen.frame;
            if (cursor.x >= f.origin.x && cursor.x <= f.origin.x + f.size.width &&
                cursor.y >= f.origin.y && cursor.y <= f.origin.y + f.size.height) {
                chosen = screen;
                break;
            }
        }
        if (!chosen) chosen = [NSScreen mainScreen] ?: screens.firstObject;
        if (!chosen) return 0;

        NSRect f = chosen.frame;
        NSNumber *screenNumber = chosen.deviceDescription[@"NSScreenNumber"];
        CGDirectDisplayID did = screenNumber ? (CGDirectDisplayID)[screenNumber unsignedIntValue] : CGMainDisplayID();
        CGRect cgBounds = CGDisplayBounds(did);

        if (cocoa_x) *cocoa_x = f.origin.x;
        if (cocoa_y) *cocoa_y = f.origin.y;
        if (quartz_x) *quartz_x = cgBounds.origin.x;
        if (quartz_y) *quartz_y = cgBounds.origin.y;
        if (width) *width = f.size.width;
        if (height) *height = f.size.height;
        if (scale) *scale = chosen.backingScaleFactor > 0.0 ? chosen.backingScaleFactor : 1.0;
        if (display_id) *display_id = (uint32_t)did;
        return 1;
    }
}

int keyline_screenshot_capture_display(
    uint32_t display_id,
    double quartz_x,
    double quartz_y,
    double width,
    double height,
    double scale
) {
    @autoreleasepool {
        if (!CGPreflightScreenCaptureAccess()) return 0;
        if (width <= 0.0 || height <= 0.0) return 0;
        double effectiveScale = scale > 0.0 ? scale : 1.0;
        __block CGImageRef captured = NULL;

        if (@available(macOS 14.0, *)) {
            dispatch_semaphore_t ready = dispatch_semaphore_create(0);
            [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                                      onScreenWindowsOnly:YES
                                                        completionHandler:^(SCShareableContent *content, NSError *error) {
                if (error || !content || content.displays.count == 0) {
                    dispatch_semaphore_signal(ready);
                    return;
                }
                SCDisplay *target = nil;
                for (SCDisplay *d in content.displays) {
                    if (d.displayID == (CGDirectDisplayID)display_id) {
                        target = d;
                        break;
                    }
                }
                if (!target) {
                    CGRect expected = CGRectMake(quartz_x, quartz_y, width, height);
                    for (SCDisplay *d in content.displays) {
                        CGRect bounds = CGDisplayBounds(d.displayID);
                        if (CGRectIntersectsRect(bounds, expected)) {
                            target = d;
                            break;
                        }
                    }
                }
                if (!target) target = content.displays.firstObject;
                if (!target) {
                    dispatch_semaphore_signal(ready);
                    return;
                }

                SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:target excludingWindows:@[]];
                SCStreamConfiguration *config = [[SCStreamConfiguration alloc] init];
                config.width = (size_t)llround(width * effectiveScale);
                config.height = (size_t)llround(height * effectiveScale);
                config.showsCursor = NO;
                config.scalesToFit = NO;
                config.capturesAudio = NO;
                config.captureResolution = SCCaptureResolutionBest;

                [SCScreenshotManager captureImageWithFilter:filter
                                              configuration:config
                                          completionHandler:^(CGImageRef image, NSError *capError) {
                    if (!capError && image && CGImageGetWidth(image) > 0 && CGImageGetHeight(image) > 0) {
                        captured = CGImageRetain(image);
                    }
                    dispatch_semaphore_signal(ready);
                }];
            }];
            dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 1800 * NSEC_PER_MSEC));
        }

        if (!captured) {
            typedef CGImageRef (*LegacyCapture)(CGRect, CGWindowListOption, CGWindowID, CGWindowImageOption);
            LegacyCapture capture = (LegacyCapture)dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
            if (capture) {
                CGRect region = CGRectMake(quartz_x, quartz_y, width, height);
                CGImageRef img = capture(region, kCGWindowListOptionOnScreenOnly, kCGNullWindowID, kCGWindowImageBestResolution);
                if (img && CGImageGetWidth(img) > 0 && CGImageGetHeight(img) > 0) {
                    captured = img;
                } else if (img) {
                    CGImageRelease(img);
                }
            }
        }

        if (!captured) return 0;
        storeCapturedImage(captured, width, height);
        CGImageRelease(captured);
        return 1;
    }
}

int keyline_screenshot_present(
    void *ns_window_ptr,
    double cocoa_x,
    double cocoa_y,
    double width,
    double height,
    double scale
) {
    @autoreleasepool {
        if (!ns_window_ptr) return 0;
        ensureShotLock();
        [gShotLock lock];
        CGImageRef img = gCapturedImage ? CGImageRetain(gCapturedImage) : NULL;
        [gShotLock unlock];
        if (!img) return 0;

        if (!gShotPanel || !gBackdropView) {
            keyline_screenshot_attach_backdrop(ns_window_ptr);
        }
        if (!gShotPanel) {
            CGImageRelease(img);
            return 0;
        }

        NSWindow *carrierWin = (__bridge NSWindow *)ns_window_ptr;
        keylineSilenceScreenshotCarrier(carrierWin);

        NSView *backdrop = gBackdropView;

        [CATransaction begin];
        [CATransaction setDisableActions:YES];

        keylineApplyScreenshotPanelAttrs(gShotPanel);

        NSRect targetFrame = NSMakeRect(cocoa_x, cocoa_y, width, height);
        if (!NSEqualRects(gShotPanel.frame, targetFrame)) {
            [gShotPanel setFrame:targetFrame display:NO];
        }

        if (backdrop) {
            backdrop.wantsLayer = YES;
            backdrop.frame = gShotPanel.contentView.bounds;
            backdrop.layer.contentsScale = scale > 0.0 ? scale : 1.0;
            backdrop.layer.contentsGravity = kCAGravityResize;
            backdrop.layer.contents = (__bridge id)img;
            backdrop.hidden = NO;
        }
        if (gWebContentView) {
            gWebContentView.frame = gShotPanel.contentView.bounds;
        }

        [gShotPanel.contentView layoutSubtreeIfNeeded];
        [gShotPanel displayIfNeeded];

        // Cover the entire display with the opaque frozen frame using our non-activating
        // NSPanel so it appears directly over both Desktop and native Full-Screen Spaces
        // without triggering an AppKit activation or Space transition.
        [gShotPanel orderFrontRegardless];

        [CATransaction commit];
        [CATransaction flush];

        CGImageRelease(img);

        [gShotPanel makeKeyAndOrderFront:nil];
        NSView *wv = keylineFindFirstWebView(gWebContentView);
        if (wv) {
            [gShotPanel makeFirstResponder:wv];
        }
        atomic_store(&gShotVisible, 1);
        return 1;
    }
}

void keyline_screenshot_dismiss(void *ns_window_ptr) {
    @autoreleasepool {
        atomic_store(&gShotVisible, 0);
        if (gShotPanel) {
            NSView *backdrop = gBackdropView;
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            gShotPanel.animationBehavior = NSWindowAnimationBehaviorNone;
            [gShotPanel orderOut:nil];
            if (backdrop) {
                backdrop.layer.contents = nil;
                backdrop.hidden = YES;
            }
            [CATransaction commit];
        }
        if (ns_window_ptr) {
            NSWindow *carrierWin = (__bridge NSWindow *)ns_window_ptr;
            keylineSilenceScreenshotCarrier(carrierWin);
        }
        storeCapturedImage(NULL, 0.0, 0.0);
    }
}

int keyline_screenshot_is_visible(void) {
    return atomic_load(&gShotVisible) != 0 ? 1 : 0;
}

int keyline_screenshot_crop_png(
    double x,
    double y,
    double w,
    double h,
    int copy_to_clipboard,
    uint8_t **out_bytes,
    size_t *out_len
) {
    @autoreleasepool {
        if (out_bytes) *out_bytes = NULL;
        if (out_len) *out_len = 0;

        ensureShotLock();
        [gShotLock lock];
        CGImageRef img = gCapturedImage ? CGImageRetain(gCapturedImage) : NULL;
        double logicalW = gCapturedLogicalW;
        double logicalH = gCapturedLogicalH;
        [gShotLock unlock];

        if (!img || logicalW <= 0.0 || logicalH <= 0.0 || w <= 0.0 || h <= 0.0) {
            if (img) CGImageRelease(img);
            return 0;
        }

        size_t imgW = CGImageGetWidth(img);
        size_t imgH = CGImageGetHeight(img);
        double scaleX = (double)imgW / logicalW;
        double scaleY = (double)imgH / logicalH;

        double px = floor(fmax(0.0, x * scaleX));
        double py = floor(fmax(0.0, y * scaleY));
        double pw = ceil(fmax(1.0, w * scaleX));
        double ph = ceil(fmax(1.0, h * scaleY));
        if (px >= (double)imgW) px = (double)imgW - 1.0;
        if (py >= (double)imgH) py = (double)imgH - 1.0;
        if (px + pw > (double)imgW) pw = (double)imgW - px;
        if (py + ph > (double)imgH) ph = (double)imgH - py;

        CGImageRef cropped = CGImageCreateWithImageInRect(img, CGRectMake(px, py, pw, ph));
        CGImageRelease(img);
        if (!cropped) return 0;

        NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:cropped];
        CGImageRelease(cropped);
        if (!rep) return 0;

        NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        if (!png || png.length == 0) return 0;

        if (copy_to_clipboard) {
            void (^writePasteboard)(void) = ^{
                NSPasteboard *pb = [NSPasteboard generalPasteboard];
                [pb clearContents];
                [pb setData:png forType:NSPasteboardTypePNG];
            };
            if ([NSThread isMainThread]) {
                writePasteboard();
            } else {
                dispatch_sync(dispatch_get_main_queue(), writePasteboard);
            }
        }

        if (out_bytes && out_len) {
            uint8_t *buf = (uint8_t *)malloc(png.length);
            if (!buf) return 0;
            memcpy(buf, png.bytes, png.length);
            *out_bytes = buf;
            *out_len = png.length;
        }
        return 1;
    }
}

void keyline_screenshot_free_bytes(uint8_t *ptr) {
    if (ptr) free(ptr);
}
