// Run from the repository root on macOS. Pass --real-time to wait the full 60s.
// xcrun clang -fobjc-arc -mmacosx-version-min=13.0 -framework AppKit -framework WebKit src-tauri/tests/browser_idle_macos.m -o /tmp/keyline-browser-idle && /tmp/keyline-browser-idle
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wnullability-completeness"
#import "../src/platform/macos/webview_bridge.m"
#pragma clang diagnostic pop

bool keyline_is_english(void) { return true; }

static void waitUntil(BOOL (^condition)(void), NSTimeInterval seconds) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
    while (!condition()) {
        assert(deadline.timeIntervalSinceNow > 0);
        @autoreleasepool {
            [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
        }
    }
}

static NSString *result;
static NSString *failure;
static void onEval(void * __unused ctx, const char *json, const char *error) {
    result = json ? @(json) : nil;
    failure = error ? @(error) : nil;
}

static void evaluate(const char *script) {
    result = failure = nil;
    keyline_browser_eval_tab("b", script, NULL, onEval);
    waitUntil(^BOOL{ return result || failure; }, 10);
}

static BOOL captured;
static void onImage(void * __unused ctx, const unsigned char *png, size_t len, const char *error) {
    assert(!error && png && len > 0);
    NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:[NSData dataWithBytes:png length:len]];
    NSColor *center = [[rep colorAtX:rep.pixelsWide / 2 y:rep.pixelsHigh / 2]
        colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
    // Allow for the display's color profile when converting back to sRGB.
    assert(center.redComponent > 0.85 && center.greenComponent < 0.25 && center.blueComponent < 0.25);
    printf("screenshot %ldx%ld, content verified\n", (long)rep.pixelsWide, (long)rep.pixelsHigh);
    captured = YES;
}

static void expire(KeylineTabDelegate *tab) {
    assert(tab.idleTimer.isValid);
    [tab.idleTimer fire];
    waitUntil(^BOOL{ return tab.detached; }, 5);
    assert(tab.webView.window == nil && !tab.idleTimer);
}

static NSUInteger attachedCount(KeylineBrowserHost *host) {
    NSUInteger count = 0;
    for (WKWebView *wv in host.tabs.allValues) if (wv.window) count++;
    return count;
}

static NSDictionary *lastMeta;
static NSMutableArray<NSString *> *gestures;
static void onEvent(const char *raw) {
    NSData *data = [NSData dataWithBytes:raw length:strlen(raw)];
    NSDictionary *event = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if ([event[@"type"] isEqual:@"meta"] && [event[@"tabId"] isEqual:@"b"]) lastMeta = event;
    if ([event[@"type"] hasPrefix:@"user_"]) {
        [gestures addObject:[NSString stringWithFormat:@"%@/%@", event[@"tabId"], event[@"type"]]];
    }
}

static void checkGestures(KeylineBrowserHost *host) {
    gestures = [NSMutableArray array];
    [host.delegates[@"a"] keepAfterGesture];
    [host.delegates[@"a"] keepAfterGesture];
    [host.delegates[@"b"] keepAfterGesture];
    [host.delegates[@"a"] noteUserInteraction];
    [host.delegates[@"a"] noteUserInteraction];
    [host.delegates[@"b"] noteUserInteraction];
    [host.delegates[@"c"] keepAfterGesture];
    [host.delegates[@"c"] keepAfterGesture];
    NSArray *expected = @[@"a/user_edit", @"b/user_edit", @"a/user_interact", @"b/user_interact", @"c/user_interact"];
    assert([gestures isEqual:expected] && !host.delegates[@"c"].preview);
    printf("per-tab keep gestures, click throttling and preview promotion passed\n");
}

// Supply controlled media responses without playing audio or requesting any
// camera/microphone permissions. The remaining tests use unmodified WKWebViews.
@interface MediaFixture : WKWebView
@property (nonatomic) BOOL busy;
@property (nonatomic) WKMediaCaptureState capture;
@property (nonatomic, copy) void (^respond)(WKMediaPlaybackState);
@end

@implementation MediaFixture
- (BOOL)isLoading { return self.busy; }
- (WKMediaCaptureState)microphoneCaptureState { return self.capture; }
- (void)requestMediaPlaybackStateWithCompletionHandler:(void (^)(WKMediaPlaybackState))reply {
    self.respond = reply;
}
@end

static void checkBusyTabs(KeylineBrowserHost *host) {
    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    MediaFixture *wv = [[MediaFixture alloc] initWithFrame:NSMakeRect(0, 0, 16, 16) configuration:config];
    [host.backstageView addSubview:wv];
    KeylineTabDelegate *tab = [[KeylineTabDelegate alloc] initWithTabId:@"test" webView:wv host:host];
    wv.busy = YES;
    [tab scheduleIdleTimer];
    [tab.idleTimer fire];
    assert(!wv.respond && tab.idleTimer.valid);
    wv.busy = NO;
    [tab.idleTimer fire];
    wv.respond(WKMediaPlaybackStatePlaying);
    assert(!tab.detached && tab.idleTimer.valid);
    wv.capture = WKMediaCaptureStateActive;
    [tab.idleTimer fire];
    wv.respond(WKMediaPlaybackStateNone);
    assert(!tab.detached && tab.idleTimer.valid);
    wv.capture = WKMediaCaptureStateNone;
    [tab.idleTimer fire];
    [tab prepareForAccess];
    wv.respond(WKMediaPlaybackStateNone);
    assert(!tab.detached && tab.idleTimer.valid);
    [tab.idleTimer fire];
    wv.respond(WKMediaPlaybackStateNone);
    assert(tab.detached && !wv.window);
    printf("loading, playback, capture and late callback guards passed\n");
}

int main(int argc, char **argv) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        // Never show the window. Use an ephemeral data store and inline documents.
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1800, 1200)
            styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
        NSView *root = [[NSView alloc] initWithFrame:window.contentView.bounds];
        [window.contentView addSubview:root];
        KeylineBrowserHost *host = KeylineBrowserHost.shared;
        [host attachHostWebView:root];
        checkBusyTabs(host);
        for (NSString *tid in @[@"a", @"b", @"c"]) {
            WKWebView *wv = [host createTab:tid urlString:@"" profileId:@"ephemeral" preview:[tid isEqual:@"c"]];
            [wv loadHTMLString:@"<title>Ready</title><body style='background:red'><input>" baseURL:nil];
            if (@available(macOS 14.0, *)) {
                assert(wv.configuration.preferences.inactiveSchedulingPolicy == WKInactiveSchedulingPolicySuspend);
            }
        }
        [host syncViewportWithHost:root visible:YES x:0 y:0 width:760 height:520 activeTabId:@"a"];
        waitUntil(^BOOL{
            for (WKWebView *wv in host.tabs.allValues) if (wv.isLoading || ![wv.title isEqual:@"Ready"]) return NO;
            return YES;
        }, 10);
        KeylineTabDelegate *b = host.delegates[@"b"];
        KeylineTabDelegate *c = host.delegates[@"c"];
        keyline_browser_set_event_callback(onEvent);
        checkGestures(host);
        assert(!host.delegates[@"a"].idleTimer && attachedCount(host) == 3);
        assert(NSEqualSizes(b.webView.frame.size, NSMakeSize(1280, 800)));
        keyline_browser_snapshot_tab("b", NULL, onImage);
        waitUntil(^BOOL{ return captured; }, 10);
        captured = NO;
        NSTimer *first = b.idleTimer;
        evaluate("document.querySelector('input').value = 'unsaved'");
        assert(!failure && b.idleTimer != first && !first.valid);
        assert(b.idleTimer.fireDate.timeIntervalSinceNow > 50);
        if (argc == 2 && strcmp(argv[1], "--real-time") == 0) {
            waitUntil(^BOOL{ return b.detached && c.detached; }, 70);
        } else {
            expire(b);
            expire(c);
        }
        root.frame = NSMakeRect(0, 0, 2400, 1600);
        [host layoutTabs];
        assert(attachedCount(host) == 1 && host.tabs.count == 3);
        printf("attached 3 -> 1 after idle and resize, retained 3\n");
        evaluate("document.querySelector('input').value");
        assert([result isEqual:@"\"unsaved\""] && attachedCount(host) == 2 && c.detached);
        expire(b);
        keyline_browser_snapshot_tab("b", NULL, onImage);
        waitUntil(^BOOL{ return captured; }, 10);
        assert(attachedCount(host) == 2 && c.detached);
        expire(b);
        [host syncViewportWithHost:root visible:YES x:0 y:0 width:760 height:520 activeTabId:@"b"];
        assert(!b.detached && !b.idleTimer && b.webView.window == window);
        [host syncViewportWithHost:root visible:NO x:0 y:0 width:0 height:0 activeTabId:nil];
        expire(b);
        [host navigateTab:@"b" action:@"url" urlString:@"about:blank"];
        assert(b.webView.window == window && b.idleTimer.valid);
        waitUntil(^BOOL{ return !b.webView.loading; }, 5);
        // Simulate WebKit's callback without killing any system processes.
        [b webViewWebContentProcessDidTerminate:b.webView];
        [host layoutTabs];
        assert(b.detached && [lastMeta[@"documentLost"] boolValue] && !b.webView.loading);
        evaluate("document.title = 'stale'");
        assert([failure containsString:@"browser_snapshot"] && !b.detached);
        waitUntil(^BOOL{ return !b.documentLost && !b.webView.loading; }, 5);
        assert([lastMeta[@"documentGeneration"] integerValue] == 1 && ![lastMeta[@"documentLost"] boolValue]);
        assert(![b.webView.title isEqual:@"stale"]);
        NSTimer *last = b.idleTimer;
        [host closeAllTabs];
        assert(!last.valid && !host.tabs.count && !host.delegates.count && !host.backstageView.subviews.count);
        printf("eval, unsaved input, reveal, navigation, simulated termination and close passed, retained 0\n");
    }
    return 0;
}
