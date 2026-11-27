#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>

// WindowServer normally displays the foreground application's cursor. These
// optional symbols let the passive menu supply its own while the pointer is over an action.
extern int CGSMainConnectionID(void) __attribute__((weak_import));
extern CGError CGSCopyConnectionProperty(int, int, CFStringRef, CFTypeRef *) __attribute__((weak_import));
extern CGError CGSSetConnectionProperty(int, int, CFStringRef, CFTypeRef) __attribute__((weak_import));

// All access is on the AppKit main thread. The application has one passive menu.
static __weak NSWindow *menuWindow;
static NSRect actions;
static NSCursor *previousCursor;
static BOOL enabledBackgroundCursor;

void keyline_refresh_context_cursor(void) {
    NSPoint point = NSEvent.mouseLocation;
    BOOL overAction = menuWindow.visible && NSPointInRect(point, actions)
        && [NSWindow windowNumberAtPoint:point belowWindowWithWindowNumber:0] == menuWindow.windowNumber;
    if (overAction == (previousCursor != nil)) return;

    CFStringRef key = CFSTR("SetsCursorInBackground");
    if (!overAction) {
        if (NSCursor.currentCursor == NSCursor.pointingHandCursor) [previousCursor set];
        if (enabledBackgroundCursor) {
            int connection = CGSMainConnectionID();
            CGSSetConnectionProperty(connection, connection, key, kCFBooleanFalse);
        }
        previousCursor = nil;
        enabledBackgroundCursor = NO;
        return;
    }

    if (!NSApp.active) {
        if (!CGSMainConnectionID || !CGSCopyConnectionProperty || !CGSSetConnectionProperty) return;
        int connection = CGSMainConnectionID();
        CFTypeRef value = NULL;
        CGSCopyConnectionProperty(connection, connection, key, &value);
        BOOL alreadyEnabled = value && CFEqual(value, kCFBooleanTrue);
        if (value) CFRelease(value);
        if (!alreadyEnabled) {
            if (CGSSetConnectionProperty(connection, connection, key, kCFBooleanTrue) != kCGErrorSuccess) return;
            enabledBackgroundCursor = YES;
        }
    }
    previousCursor = NSCursor.currentCursor;
    [NSCursor.pointingHandCursor set];
}

void keyline_set_context_cursor_region(NSWindow *window, double x, double y, double width, double height) {
    menuWindow = window;
    // Convert Quartz's top-down screen coordinates to AppKit's bottom-up coordinates.
    actions = window ? NSMakeRect(x, NSMaxY(NSScreen.screens.firstObject.frame) - y - height, width, height) : NSZeroRect;
    keyline_refresh_context_cursor();
}
