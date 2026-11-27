#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <dlfcn.h>
#import <math.h>

// All capture paths use Quartz global display points (the coordinate space of the input event).
static int sampleSRGB(CGImageRef image, CGFloat fractionX, CGFloat fractionY) {
    if (!image || !CGImageGetWidth(image) || !CGImageGetHeight(image)) return -1;
    CGRect pixel = CGRectMake(floor(fractionX * CGImageGetWidth(image)),
                              floor(fractionY * CGImageGetHeight(image)), 1, 1);
    CGImageRef crop = CGImageCreateWithImageInRect(image, pixel);
    if (!crop) return -1;
    uint8_t rgba[4] = {0};
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef context = CGBitmapContextCreate(rgba, 1, 1, 8, 4, space,
        kCGBitmapByteOrder32Big | kCGImageAlphaPremultipliedLast);
    CGColorSpaceRelease(space);
    if (context) {
        CGContextDrawImage(context, CGRectMake(0, 0, 1, 1), crop);
        CGContextRelease(context);
    }
    CGImageRelease(crop);
    return rgba[3] == 255 ? (rgba[0] << 16) | (rgba[1] << 8) | rgba[2] : -1;
}

// Called on the context capture worker, before the panel becomes visible.
int keyline_pointer_color(double x, double y) {
    @autoreleasepool {
        if (!CGPreflightScreenCaptureAccess()) return -2; // Permission is requested only on an explicit menu click.
        CGRect region = CGRectMake(floor(x), floor(y), 1, 1);
        CGFloat fx = x - region.origin.x, fy = y - region.origin.y;
        if (@available(macOS 14.0, *)) {
            dispatch_semaphore_t ready = dispatch_semaphore_create(0);
            __block int result = -1;
            void (^finish)(CGImageRef, NSError *) = ^(CGImageRef image, NSError *error) {
                if (!error) result = sampleSRGB(image, fx, fy);
                dispatch_semaphore_signal(ready);
            };
            if (@available(macOS 15.2, *)) {
                [SCScreenshotManager captureImageInRect:region completionHandler:finish];
            } else {
                [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
                    completionHandler:^(SCShareableContent *content, NSError *error) {
                        for (SCDisplay *display in content.displays) {
                            CGRect frame = CGDisplayBounds(display.displayID);
                            if (!CGRectContainsPoint(frame, CGPointMake(x, y))) continue;
                            SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:@[]];
                            SCStreamConfiguration *config = [SCStreamConfiguration new];
                            config.sourceRect = CGRectOffset(region, -frame.origin.x, -frame.origin.y);
                            CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display.displayID);
                            size_t scale = mode ? MAX(1, lround((double)CGDisplayModeGetPixelWidth(mode) / MAX(1, CGDisplayModeGetWidth(mode)))) : 1;
                            if (mode) CGDisplayModeRelease(mode);
                            config.width = scale;
                            config.height = scale;
                            config.showsCursor = NO;
                            [SCScreenshotManager captureImageWithFilter:filter configuration:config completionHandler:finish];
                            return;
                        }
                        finish(NULL, error);
                    }];
            }
            if (dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 350 * NSEC_PER_MSEC))) return -1;
            return result;
        }
        // The macOS 13 API was removed from newer SDK headers.
        typedef CGImageRef (*LegacyCapture)(CGRect, CGWindowListOption, CGWindowID, CGWindowImageOption);
        LegacyCapture capture = (LegacyCapture)dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
        if (!capture) return -1;
        CGImageRef image = capture(region, kCGWindowListOptionOnScreenOnly, kCGNullWindowID, kCGWindowImageBestResolution);
        int result = sampleSRGB(image, fx, fy);
        if (image) CGImageRelease(image);
        return result;
    }
}
