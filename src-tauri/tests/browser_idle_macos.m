// Run from the repository root on macOS. Pass --real-time to wait the full 60s.
// xcrun clang -fobjc-arc -mmacosx-version-min=13.0 -framework AppKit -framework WebKit src-tauri/tests/browser_idle_macos.m -o /tmp/keyline-browser-idle && /tmp/keyline-browser-idle
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wnullability-completeness"
#import "../src/platform/macos/webview_bridge.m"
#pragma clang diagnostic pop
#import <objc/runtime.h>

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
static NSMutableArray<NSString *> *passkeyEvents;
static NSMutableArray<NSDictionary *> *popupEvents;
static void onEvent(const char *raw) {
    NSData *data = [NSData dataWithBytes:raw length:strlen(raw)];
    NSDictionary *event = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if ([event[@"type"] isEqual:@"meta"] && [event[@"tabId"] isEqual:@"b"]) lastMeta = event;
    if ([event[@"type"] hasPrefix:@"user_"]) {
        [gestures addObject:[NSString stringWithFormat:@"%@/%@", event[@"tabId"], event[@"type"]]];
    }
    if ([event[@"type"] isEqual:@"passkey_unsupported"]) {
        [passkeyEvents addObject:[NSString stringWithFormat:@"%@/%@", event[@"tabId"], event[@"action"]]];
    }
    if ([event[@"type"] isEqual:@"new_tab"] || [event[@"type"] isEqual:@"tab_closed"]) {
        [popupEvents addObject:event];
    }
}

@interface MockScriptMessage : NSObject
@property (nonatomic, copy) NSString *name;
@property (nonatomic, strong) id body;
@property (nonatomic, weak) WKWebView *webView;
@end

@implementation MockScriptMessage
@end

@interface MockOpenPanelParameters : NSObject
@property (nonatomic, assign) BOOL allowsMultipleSelection;
@property (nonatomic, assign) BOOL allowsDirectories;
@end

@implementation MockOpenPanelParameters
@end

@interface FakeOpenPanel : NSObject
@property (nonatomic, assign) BOOL canChooseFiles;
@property (nonatomic, assign) BOOL canChooseDirectories;
@property (nonatomic, assign) BOOL allowsMultipleSelection;
@property (nonatomic, assign) BOOL resolvesAliases;
@property (nonatomic, copy) NSArray<NSURL *> *URLs;
@property (nonatomic, assign) NSModalResponse nextResponse;
@property (nonatomic, weak) NSWindow *presentedOnWindow;
@property (nonatomic, assign) NSInteger beginSheetCalls;
- (void)beginSheetModalForWindow:(NSWindow *)sheetWindow completionHandler:(void (^)(NSModalResponse result))handler;
@end

@implementation FakeOpenPanel
- (void)beginSheetModalForWindow:(NSWindow *)sheetWindow completionHandler:(void (^)(NSModalResponse result))handler {
    self.presentedOnWindow = sheetWindow;
    self.beginSheetCalls += 1;
    if (handler) handler(self.nextResponse);
}
@end

static FakeOpenPanel *gFakeOpenPanel = nil;

@implementation NSOpenPanel (KeylineOpenPanelTestSwizzle)
+ (NSOpenPanel *)keyline_testOpenPanel {
    if (gFakeOpenPanel != nil) {
        return (NSOpenPanel *)gFakeOpenPanel;
    }
    return [self keyline_testOpenPanel];
}
@end

static void checkOpenPanelDelegate(KeylineBrowserHost *host) {
    KeylineTabDelegate *a = host.delegates[@"a"];
    KeylineTabDelegate *b = host.delegates[@"b"];
    assert(a != nil && b != nil);
    assert([a respondsToSelector:@selector(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:)]);

    Method orig = class_getClassMethod([NSOpenPanel class], @selector(openPanel));
    Method fake = class_getClassMethod([NSOpenPanel class], @selector(keyline_testOpenPanel));
    assert(orig != NULL && fake != NULL);
    method_exchangeImplementations(orig, fake);

    @try {
        FakeOpenPanel *panel = [[FakeOpenPanel alloc] init];
        gFakeOpenPanel = panel;
        WKFrameInfo *fakeFrame = (WKFrameInfo *)[[NSObject alloc] init];
        MockOpenPanelParameters *params = [[MockOpenPanelParameters alloc] init];
        params.allowsMultipleSelection = YES;
        params.allowsDirectories = NO;

        // 1. Background / hidden tab (b) must immediately return nil and never open a Finder sheet.
        __block BOOL called = NO;
        __block NSArray<NSURL *> *received = @[[NSURL fileURLWithPath:@"/tmp/sentinel"]];
        [b webView:b.webView
runOpenPanelWithParameters:(WKOpenPanelParameters *)params
  initiatedByFrame:fakeFrame
 completionHandler:^(NSArray<NSURL *> * _Nullable urls) {
            called = YES;
            received = urls;
        }];
        assert(called && received == nil && panel.beginSheetCalls == 0);

        // 2. Active visible tab (a): OK response delivers selected URLs and propagates flags.
        NSURL *u1 = [NSURL fileURLWithPath:@"/tmp/file-a.png"];
        NSURL *u2 = [NSURL fileURLWithPath:@"/tmp/file-b.png"];
        panel.URLs = @[u1, u2];
        panel.nextResponse = NSModalResponseOK;
        called = NO;
        received = nil;
        [a webView:a.webView
runOpenPanelWithParameters:(WKOpenPanelParameters *)params
  initiatedByFrame:fakeFrame
 completionHandler:^(NSArray<NSURL *> * _Nullable urls) {
            called = YES;
            received = urls;
        }];
        assert(called && panel.beginSheetCalls == 1);
        assert(panel.presentedOnWindow == host.hostWindow);
        assert(panel.canChooseFiles == YES && panel.canChooseDirectories == NO);
        assert(panel.allowsMultipleSelection == YES && panel.resolvesAliases == YES);
        NSArray<NSURL *> *expectedUrls = @[u1, u2];
        assert([received isEqual:expectedUrls]);

        // 3. Canceled picker returns nil so the page receives no file.
        panel.nextResponse = NSModalResponseCancel;
        called = NO;
        received = @[[NSURL fileURLWithPath:@"/tmp/sentinel"]];
        [a webView:a.webView
runOpenPanelWithParameters:(WKOpenPanelParameters *)params
  initiatedByFrame:fakeFrame
 completionHandler:^(NSArray<NSURL *> * _Nullable urls) {
            called = YES;
            received = urls;
        }];
        assert(called && received == nil && panel.beginSheetCalls == 2);

        // 4. Directory selection configures canChooseDirectories=YES, canChooseFiles=NO.
        params.allowsDirectories = YES;
        params.allowsMultipleSelection = NO;
        panel.URLs = @[[NSURL fileURLWithPath:@"/tmp/dir"]];
        panel.nextResponse = NSModalResponseOK;
        called = NO;
        received = nil;
        [a webView:a.webView
runOpenPanelWithParameters:(WKOpenPanelParameters *)params
  initiatedByFrame:fakeFrame
 completionHandler:^(NSArray<NSURL *> * _Nullable urls) {
            called = YES;
            received = urls;
        }];
        assert(called && panel.canChooseDirectories == YES && panel.canChooseFiles == NO);
        assert(panel.allowsMultipleSelection == NO && received.count == 1);
    } @finally {
        gFakeOpenPanel = nil;
        method_exchangeImplementations(orig, fake);
    }
    printf("macOS open panel delegate visibility, selection, cancel and directory guards passed\n");
}

static void checkPasskeyNotices(KeylineBrowserHost *host) {
    passkeyEvents = [NSMutableArray array];
    KeylineTabDelegate *a = host.delegates[@"a"];
    KeylineTabDelegate *b = host.delegates[@"b"];
    assert(a.passkeyToken.length > 0 && b.passkeyToken.length > 0);
    assert(![a.passkeyToken isEqualToString:b.passkeyToken]);

    MockScriptMessage *msg = [[MockScriptMessage alloc] init];
    msg.name = @"keylinePasskey";

    // Wrong webView is ignored.
    msg.webView = b.webView;
    msg.body = @{@"token": a.passkeyToken, @"action": @"get"};
    [a userContentController:a.webView.configuration.userContentController didReceiveScriptMessage:(WKScriptMessage *)msg];
    assert(passkeyEvents.count == 0);

    // Wrong token and invalid action are ignored.
    msg.webView = a.webView;
    msg.body = @{@"token": @"wrong", @"action": @"get"};
    [a userContentController:a.webView.configuration.userContentController didReceiveScriptMessage:(WKScriptMessage *)msg];
    msg.body = @{@"token": a.passkeyToken, @"action": @"evil"};
    [a userContentController:a.webView.configuration.userContentController didReceiveScriptMessage:(WKScriptMessage *)msg];
    assert(passkeyEvents.count == 0);

    // Background tab (b) is ignored while tab (a) is active.
    msg.webView = b.webView;
    msg.body = @{@"token": b.passkeyToken, @"action": @"get"};
    [b userContentController:b.webView.configuration.userContentController didReceiveScriptMessage:(WKScriptMessage *)msg];
    assert(passkeyEvents.count == 0);

    // Active visible tab (a) emits once and throttles immediate repeats.
    msg.webView = a.webView;
    msg.body = @{@"token": a.passkeyToken, @"action": @"get"};
    [a userContentController:a.webView.configuration.userContentController didReceiveScriptMessage:(WKScriptMessage *)msg];
    [a userContentController:a.webView.configuration.userContentController didReceiveScriptMessage:(WKScriptMessage *)msg];
    assert([passkeyEvents isEqual:@[@"a/get"]]);

    // After throttle window elapses, create notifications emit cleanly.
    a.lastPasskeyNoticeTime = 0;
    msg.body = @{@"token": a.passkeyToken, @"action": @"create"};
    [a userContentController:a.webView.configuration.userContentController didReceiveScriptMessage:(WKScriptMessage *)msg];
    NSArray *expectedPasskey = @[@"a/get", @"a/create"];
    assert([passkeyEvents isEqual:expectedPasskey]);

    // End-to-end live WKWebView pageWorld injection: conditional mediation and unfocused
    // WebKit rejections stay silent, while an interactive WebAuthn failure posts through
    // window.webkit.messageHandlers.keylinePasskey with the per-tab token.
    [passkeyEvents removeAllObjects];
    a.lastPasskeyNoticeTime = 0;
    [a.webView loadHTMLString:@"<title>Passkey</title><body>login</body>"
                      baseURL:[NSURL URLWithString:@"https://example.com/"]];
    waitUntil(^BOOL{ return !a.webView.isLoading && [a.webView.title isEqual:@"Passkey"]; }, 10);
    __block BOOL evalDone = NO;
    NSString *liveProbe =
        @"(async () => {"
        @"  try { await navigator.credentials.get({ mediation: 'conditional', publicKey: { challenge: new Uint8Array(8) } }); } catch (_) {}"
        @"  try { await navigator.credentials.get({ publicKey: { challenge: new Uint8Array(8) } }); } catch (_) {}"
        @"  return 'checked-unfocused';"
        @"})()";
    [a.webView callAsyncJavaScript:[NSString stringWithFormat:@"return await %@", liveProbe]
                         arguments:nil
                           inFrame:nil
                    inContentWorld:WKContentWorld.pageWorld
                 completionHandler:^(id _Nullable res, NSError * _Nullable err) {
        assert(!err && [res isEqual:@"checked-unfocused"]);
        evalDone = YES;
    }];
    waitUntil(^BOOL{ return evalDone; }, 10);
    assert(passkeyEvents.count == 0);

    // Verify real WebKit pageWorld -> WKScriptMessageHandler IPC rejects forged tokens
    // and delivers valid per-tab tokens to KeylineTabDelegate.
    evalDone = NO;
    [a.webView callAsyncJavaScript:@"window.webkit.messageHandlers.keylinePasskey.postMessage({ token: 'forged', action: 'get' }); return 'sent-forged';"
                         arguments:nil
                           inFrame:nil
                    inContentWorld:WKContentWorld.pageWorld
                 completionHandler:^(id _Nullable res, NSError * _Nullable err) {
        assert(!err && [res isEqual:@"sent-forged"]);
        evalDone = YES;
    }];
    waitUntil(^BOOL{ return evalDone; }, 10);
    assert(passkeyEvents.count == 0);

    evalDone = NO;
    [a.webView callAsyncJavaScript:@"window.webkit.messageHandlers.keylinePasskey.postMessage({ token: tok, action: 'get' }); return 'sent-valid';"
                         arguments:@{@"tok": a.passkeyToken}
                           inFrame:nil
                    inContentWorld:WKContentWorld.pageWorld
                 completionHandler:^(id _Nullable res, NSError * _Nullable err) {
        assert(!err && [res isEqual:@"sent-valid"]);
        evalDone = YES;
    }];
    waitUntil(^BOOL{ return evalDone; }, 10);
    waitUntil(^BOOL{ return passkeyEvents.count == 1; }, 5);
    assert([passkeyEvents isEqual:@[@"a/get"]]);

    printf("passkey token, visibility gating, live WKWebView IPC and throttle guards passed\n");
}

static void checkOAuthPopupOpenerAndClose(KeylineBrowserHost *host) {
    popupEvents = [NSMutableArray array];
    KeylineTabDelegate *a = host.delegates[@"a"];
    assert(a != nil && a.webView != nil);

    [a.webView loadHTMLString:
        @"<!doctype html><html><title>OpenerReady</title><body><script>"
        @"window.__msgs = [];"
        @"window.addEventListener('message', e => { window.__msgs.push(String(e.data)); });"
        @"</script></body></html>"
                      baseURL:[NSURL URLWithString:@"https://example.com/login"]];
    waitUntil(^BOOL{ return !a.webView.isLoading && [a.webView.title isEqual:@"OpenerReady"]; }, 10);

    // 1. window.open('about:blank', 'thirdPartyAuth', ...) returns a live Window handle (non-null)
    //    and preserves window.opener across script execution and window.close().
    __block BOOL openedOk = NO;
    __block BOOL done = NO;
    [a.webView evaluateJavaScript:
        @"(() => {"
        @"  const p = window.open('about:blank', 'thirdPartyAuth', 'width=600,height=700');"
        @"  window.__popup = p;"
        @"  return !!p;"
        @"})()"
                completionHandler:^(id _Nullable res, NSError * _Nullable err) {
        assert(!err);
        openedOk = [res boolValue];
        done = YES;
    }];
    waitUntil(^BOOL{ return done; }, 10);
    assert(openedOk == YES);

    waitUntil(^BOOL{
        for (NSDictionary *ev in popupEvents) {
            if ([ev[@"type"] isEqual:@"new_tab"] && [ev[@"parentTabId"] isEqual:@"a"]) return YES;
        }
        return NO;
    }, 5);

    NSDictionary *newTabEv = nil;
    for (NSDictionary *ev in popupEvents) {
        if ([ev[@"type"] isEqual:@"new_tab"] && [ev[@"parentTabId"] isEqual:@"a"]) {
            newTabEv = ev;
            break;
        }
    }
    assert(newTabEv != nil);
    assert([newTabEv[@"nativeCreated"] boolValue] == YES);
    assert([newTabEv[@"url"] isEqual:@"about:blank"]);
    NSString *popupTabId = newTabEv[@"tabId"];
    assert(popupTabId.length > 0);
    WKWebView *popupWv = host.tabs[popupTabId];
    assert(popupWv != nil);
    assert([host.delegates[popupTabId].profileId isEqual:a.profileId]);

    // 2. Child popup can postMessage back to window.opener and parent receives it.
    done = NO;
    [popupWv evaluateJavaScript:@"(() => { if (!window.opener) return 'no-opener'; window.opener.postMessage('oauth-ok', '*'); return 'posted'; })()"
              completionHandler:^(id _Nullable res, NSError * _Nullable err) {
        assert(!err && [res isEqual:@"posted"]);
        done = YES;
    }];
    waitUntil(^BOOL{ return done; }, 10);

    waitUntil(^BOOL{
        __block BOOL received = NO;
        __block BOOL checked = NO;
        [a.webView evaluateJavaScript:@"window.__msgs.includes('oauth-ok')" completionHandler:^(id _Nullable res, NSError * _Nullable err) {
            if (!err) received = [res boolValue];
            checked = YES;
        }];
        while (!checked) {
            [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        }
        return received;
    }, 5);

    // 3. window.close() inside popup triggers webViewDidClose:, closes native tab, and emits tab_closed.
    [popupWv evaluateJavaScript:@"window.close()" completionHandler:nil];
    waitUntil(^BOOL{
        for (NSDictionary *ev in popupEvents) {
            if ([ev[@"type"] isEqual:@"tab_closed"] && [ev[@"tabId"] isEqual:popupTabId]) return YES;
        }
        return NO;
    }, 5);
    assert(host.tabs[popupTabId] == nil);

    // 4. Unsafe schemes (e.g. file://) are still blocked and return null.
    NSUInteger tabCountBeforeUnsafe = host.tabs.count;
    done = NO;
    __block BOOL unsafeBlocked = NO;
    [a.webView evaluateJavaScript:@"window.open('file:///etc/passwd') === null"
                completionHandler:^(id _Nullable res, NSError * _Nullable err) {
        assert(!err);
        unsafeBlocked = [res boolValue];
        done = YES;
    }];
    waitUntil(^BOOL{ return done; }, 5);
    assert(unsafeBlocked == YES && host.tabs.count == tabCountBeforeUnsafe);
    printf("oauth popup window.open(about:blank), window.opener.postMessage, and window.close passed\n");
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

static NSWindow *gHoverTestWindow = nil;
static BOOL (*gOrigIsKeyWindow)(id, SEL) = NULL;
static NSWindowOcclusionState (*gOrigOcclusionState)(id, SEL) = NULL;
static NSInteger (*gOrigWindowNumberAtPoint)(id, SEL, NSPoint, NSInteger) = NULL;
static BOOL (*gOrigAppIsActive)(id, SEL) = NULL;

static BOOL hoverFakeIsKeyWindow(id self, SEL _cmd) {
    if (gHoverTestWindow != nil && self == gHoverTestWindow) return YES;
    return gOrigIsKeyWindow(self, _cmd);
}

static NSWindowOcclusionState hoverFakeOcclusionState(id self, SEL _cmd) {
    if (gHoverTestWindow != nil && self == gHoverTestWindow) return NSWindowOcclusionStateVisible;
    return gOrigOcclusionState(self, _cmd);
}

static NSInteger hoverFakeWindowNumberAtPoint(id self, SEL _cmd, NSPoint pt, NSInteger below) {
    if (gHoverTestWindow != nil) return gHoverTestWindow.windowNumber;
    return gOrigWindowNumberAtPoint(self, _cmd, pt, below);
}

static BOOL hoverFakeAppIsActive(id self, SEL _cmd) {
    if (gHoverTestWindow != nil) return YES;
    return gOrigAppIsActive(self, _cmd);
}

static NSString *evalWebViewSync(WKWebView *wv, NSString *js) {
    __block BOOL done = NO;
    __block NSString *out = nil;
    [wv evaluateJavaScript:js completionHandler:^(id _Nullable res, NSError * _Nullable err) {
        assert(!err);
        out = res ? [res description] : @"";
        done = YES;
    }];
    waitUntil(^BOOL{ return done; }, 5);
    return out;
}

static NSTrackingArea * _Nullable findMouseMovedTrackingArea(NSView *view) {
    for (NSTrackingArea *ta in view.trackingAreas) {
        if ((ta.options & NSTrackingMouseMoved) != 0) {
            return ta;
        }
    }
    return nil;
}

static NSEvent *makeTestMouseMoved(NSWindow *win, NSPoint pt, NSInteger num) {
    return [NSEvent mouseEventWithType:NSEventTypeMouseMoved
                              location:pt
                         modifierFlags:0
                             timestamp:NSProcessInfo.processInfo.systemUptime
                          windowNumber:win.windowNumber
                               context:nil
                           eventNumber:num
                            clickCount:0
                              pressure:0];
}

static NSEvent *makeTestEnterExit(NSEventType type, NSWindow *win, NSPoint pt, NSInteger num) {
    return [NSEvent enterExitEventWithType:type
                                  location:pt
                             modifierFlags:0
                                 timestamp:NSProcessInfo.processInfo.systemUptime
                              windowNumber:win.windowNumber
                                   context:nil
                               eventNumber:num
                            trackingNumber:0
                                  userData:NULL];
}

static BOOL posterDone;
static BOOL posterOk;
static size_t posterLen;
static unsigned char posterHeader[3];
static NSString *posterErr;
static void onPoster(void * __unused ctx, const unsigned char *bytes, size_t len, const char *error) {
    posterErr = error ? @(error) : nil;
    posterLen = len;
    if (bytes && len >= 3) {
        posterHeader[0] = bytes[0];
        posterHeader[1] = bytes[1];
        posterHeader[2] = bytes[2];
        posterOk = YES;
    } else {
        posterOk = NO;
    }
    posterDone = YES;
}

static void checkHoverCursorAndPosterIsolation(KeylineBrowserHost *host) {
    Method mKey = class_getInstanceMethod([NSWindow class], @selector(isKeyWindow));
    Method mOcc = class_getInstanceMethod([NSWindow class], @selector(occlusionState));
    Method mWinAt = class_getClassMethod([NSWindow class], @selector(windowNumberAtPoint:belowWindowWithWindowNumber:));
    Method mAct = class_getInstanceMethod([NSApplication class], @selector(isActive));
    gOrigIsKeyWindow = (BOOL (*)(id, SEL))method_getImplementation(mKey);
    gOrigOcclusionState = (NSWindowOcclusionState (*)(id, SEL))method_getImplementation(mOcc);
    gOrigWindowNumberAtPoint = (NSInteger (*)(id, SEL, NSPoint, NSInteger))method_getImplementation(mWinAt);
    gOrigAppIsActive = (BOOL (*)(id, SEL))method_getImplementation(mAct);
    method_setImplementation(mKey, (IMP)hoverFakeIsKeyWindow);
    method_setImplementation(mOcc, (IMP)hoverFakeOcclusionState);
    method_setImplementation(mWinAt, (IMP)hoverFakeWindowNumberAtPoint);
    method_setImplementation(mAct, (IMP)hoverFakeAppIsActive);

    NSWindow *win = [[NSWindow alloc] initWithContentRect:NSMakeRect(-10000, -10000, 800, 600)
                                                styleMask:NSWindowStyleMaskBorderless
                                                  backing:NSBackingStoreBuffered
                                                    defer:NO];
    gHoverTestWindow = win;
    win.acceptsMouseMovedEvents = YES;

    WKWebViewConfiguration *hostCfg = [[WKWebViewConfiguration alloc] init];
    hostCfg.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    WKWebView *hostWv = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 800, 600) configuration:hostCfg];
    [win.contentView addSubview:hostWv];
    [hostWv loadHTMLString:
        @"<!doctype html><html><title>HostReady</title>"
        @"<body style='margin:0;width:100vw;height:100vh;cursor:default'>"
        @"<button id='side' style='position:fixed;left:0;top:0;width:180px;height:100vh;cursor:pointer;border:0'>S</button>"
        @"<script>window.__mm=0;window.addEventListener('mousemove',()=>{window.__mm++;});</script>"
        @"</body></html>"
                   baseURL:nil];

    [host attachHostWebView:hostWv];
    WKWebView *tabWv = [host createTab:@"hover-tab" urlString:@"" profileId:@"ephemeral" preview:NO];
    WKWebView *bgWv = [host createTab:@"hover-bg" urlString:@"" profileId:@"ephemeral" preview:NO];
    [tabWv loadHTMLString:
        @"<!doctype html><html><title>TabReady</title>"
        @"<body style='margin:0;width:100vw;height:100vh;background:#2266cc'>"
        @"<button id='btn' style='width:100%;height:100%;cursor:pointer;border:0'>BTN</button>"
        @"<script>window.__mm=0;window.addEventListener('mousemove',()=>{window.__mm++;});</script>"
        @"</body></html>"
                  baseURL:nil];
    [bgWv loadHTMLString:@"<!doctype html><html><title>BgReady</title><body style='background:green'>BG</body></html>" baseURL:nil];

    // Place tabWv at DOM (200, 100, 500x450) -> AppKit (200, 50, 500x450)
    [host syncViewportWithHost:hostWv visible:YES x:200 y:100 width:500 height:450 activeTabId:@"hover-tab"];
    waitUntil(^BOOL{
        return !hostWv.isLoading && [hostWv.title isEqual:@"HostReady"]
            && !tabWv.isLoading && [tabWv.title isEqual:@"TabReady"]
            && !bgWv.isLoading && [bgWv.title isEqual:@"BgReady"];
    }, 10);

    [[NSNotificationCenter defaultCenter] postNotificationName:NSWindowDidBecomeKeyNotification object:win];
    [[NSNotificationCenter defaultCenter] postNotificationName:NSWindowDidChangeOcclusionStateNotification object:win];

    // 1. macOS 14+ clipsToBounds: active tab visibleRect is clamped to its bounds,
    //    and backstage tab visibleRect is empty so it cannot receive window mouse tracking.
    if ([tabWv respondsToSelector:@selector(clipsToBounds)]) {
        assert(tabWv.clipsToBounds == YES);
        assert(bgWv.clipsToBounds == YES);
        assert(host.backstageView.clipsToBounds == YES);
        assert(NSEqualRects(tabWv.visibleRect, tabWv.bounds));
        assert(NSIsEmptyRect(bgWv.visibleRect));
    }

    // 2. Host tracking area is wrapped by KeylineHostTrackingProxy; non-MouseMoved areas stay unwrapped.
    NSTrackingArea *hostMoveTA = findMouseMovedTrackingArea(hostWv);
    NSTrackingArea *tabMoveTA = findMouseMovedTrackingArea(tabWv);
    assert(hostMoveTA != nil && tabMoveTA != nil);
    assert([hostMoveTA.owner isKindOfClass:[KeylineHostTrackingProxy class]]);
    assert(![tabMoveTA.owner isKindOfClass:[KeylineHostTrackingProxy class]]);

    // 3. Hover host sidebar button at (50, 250) -> host receives mousemove & :hover.
    [hostMoveTA.owner mouseMoved:makeTestMouseMoved(win, NSMakePoint(50, 250), 1)];
    waitUntil(^BOOL{
        return [evalWebViewSync(hostWv, @"String(document.querySelector('#side:hover') !== null)") isEqual:@"true"];
    }, 5);
    assert(NSCursor.currentCursor == NSCursor.pointingHandCursor);
    NSInteger hostMovesBeforeTab = [evalWebViewSync(hostWv, @"String(window.__mm)") integerValue];
    assert(hostMovesBeforeTab >= 1);

    // 4. Move into tabWv button at (400, 250): both overlapping tracking areas receive mouseMoved.
    //    First transition exits host (clearing #side:hover), subsequent moves inside tabWv must
    //    NEVER leak into hostWv and must keep NSCursor.pointingHandCursor intact!
    NSEvent *enterTabMove = makeTestMouseMoved(win, NSMakePoint(400, 250), 2);
    [hostMoveTA.owner mouseMoved:enterTabMove];
    [tabMoveTA.owner mouseEntered:makeTestEnterExit(NSEventTypeMouseEntered, win, NSMakePoint(400, 250), 3)];
    [tabMoveTA.owner mouseMoved:enterTabMove];
    waitUntil(^BOOL{
        return [evalWebViewSync(hostWv, @"String(document.querySelector('#side:hover') !== null)") isEqual:@"false"]
            && [evalWebViewSync(tabWv, @"String(document.querySelector('#btn:hover') !== null)") isEqual:@"true"];
    }, 5);

    // Reset baseline after boundary exit, then move inside tabWv and send to BOTH owners.
    NSInteger hostMovesAfterEnter = [evalWebViewSync(hostWv, @"String(window.__mm)") integerValue];
    for (NSInteger step = 0; step < 3; step++) {
        NSEvent *mv = makeTestMouseMoved(win, NSMakePoint(410 + step * 5, 260 + step * 5), 10 + step);
        [tabMoveTA.owner mouseMoved:mv];
        [hostMoveTA.owner mouseMoved:mv];
    }
    waitUntil(^BOOL{
        return [evalWebViewSync(tabWv, @"String(window.__mm)") integerValue] >= 4
            && NSCursor.currentCursor == NSCursor.pointingHandCursor;
    }, 5);
    // Spin briefly to verify no delayed host cursor clobber or leaked mousemove arrives.
    NSDate *settle = [NSDate dateWithTimeIntervalSinceNow:0.2];
    while (settle.timeIntervalSinceNow > 0) {
        [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.02]];
    }
    assert(NSCursor.currentCursor == NSCursor.pointingHandCursor);
    assert([evalWebViewSync(hostWv, @"String(window.__mm)") integerValue] == hostMovesAfterEnter);

    // 5. Move back out of tabWv onto host empty area (750, 250) -> tab clears :hover, host resumes & sets arrow.
    [tabMoveTA.owner mouseExited:makeTestEnterExit(NSEventTypeMouseExited, win, NSMakePoint(750, 250), 20)];
    [hostMoveTA.owner mouseMoved:makeTestMouseMoved(win, NSMakePoint(750, 250), 21)];
    waitUntil(^BOOL{
        return [evalWebViewSync(tabWv, @"String(document.querySelector('#btn:hover') !== null)") isEqual:@"false"]
            && [evalWebViewSync(hostWv, @"String(window.__mm)") integerValue] > hostMovesAfterEnter
            && NSCursor.currentCursor == NSCursor.arrowCursor;
    }, 5);

    // 6. Fast poster snapshot succeeds for visible tab (valid JPEG) and rejects backstage tab.
    posterDone = NO;
    posterOk = NO;
    posterLen = 0;
    posterErr = nil;
    keyline_browser_snapshot_poster("hover-tab", NULL, onPoster);
    waitUntil(^BOOL{ return posterDone; }, 5);
    assert(posterOk && posterErr == nil && posterLen > 100);
    assert(posterHeader[0] == 0xFF && posterHeader[1] == 0xD8 && posterHeader[2] == 0xFF);

    posterDone = NO;
    posterOk = NO;
    posterErr = nil;
    keyline_browser_snapshot_poster("hover-bg", NULL, onPoster);
    waitUntil(^BOOL{ return posterDone; }, 5);
    assert(!posterOk && posterErr != nil);

    // 7. Dynamic addTrackingArea/removeTrackingArea on hostWv stays wrapped.
    NSTrackingArea *dynTA = [[NSTrackingArea alloc] initWithRect:hostWv.bounds
                                                         options:(NSTrackingMouseMoved | NSTrackingActiveInKeyWindow | NSTrackingInVisibleRect)
                                                           owner:hostWv
                                                        userInfo:nil];
    [hostWv addTrackingArea:dynTA];
    assert([host.hostTrackingWrappers objectForKey:dynTA] != nil);
    [hostWv removeTrackingArea:dynTA];
    assert([host.hostTrackingWrappers objectForKey:dynTA] == nil);

    [host closeAllTabs];
    gHoverTestWindow = nil;
    method_setImplementation(mKey, (IMP)gOrigIsKeyWindow);
    method_setImplementation(mOcc, (IMP)gOrigOcclusionState);
    method_setImplementation(mWinAt, (IMP)gOrigWindowNumberAtPoint);
    method_setImplementation(mAct, (IMP)gOrigAppIsActive);
    printf("hover/cursor isolation, clipsToBounds, and dynamic tracking wrapper passed\n");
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
        checkPasskeyNotices(host);
        checkOpenPanelDelegate(host);
        checkOAuthPopupOpenerAndClose(host);
        assert(!host.delegates[@"a"].idleTimer && attachedCount(host) == 3);
        assert(NSEqualSizes(b.webView.frame.size, NSMakeSize(1280, 800)));
        // Verify a backstage tab calling el.focus()/click() never steals firstResponder from the host window.
        WKWebViewConfiguration *hostCfg = [[WKWebViewConfiguration alloc] init];
        hostCfg.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
        WKWebView *fakeHostWv = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 400, 300) configuration:hostCfg];
        [window.contentView addSubview:fakeHostWv];
        [window makeFirstResponder:fakeHostWv];
        assert(window.firstResponder == fakeHostWv ||
            ([window.firstResponder isKindOfClass:[NSView class]] && [(NSView *)window.firstResponder isDescendantOf:fakeHostWv]));
        evaluate("(() => { const i = document.querySelector('input'); i.focus(); i.click(); return 'focused'; })()");
        assert([result isEqual:@"\"focused\""]);
        assert(window.firstResponder == fakeHostWv ||
            ([window.firstResponder isKindOfClass:[NSView class]] && [(NSView *)window.firstResponder isDescendantOf:fakeHostWv]));
        assert(window.firstResponder != b.webView);
        [fakeHostWv removeFromSuperview];
        printf("backstage focus isolation passed\n");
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
        assert(b.webView.window == host.backstageWindow && b.webView.window != window && b.idleTimer.valid);
        assert(!host.backstageWindow.canBecomeKeyWindow && !host.backstageWindow.canBecomeMainWindow);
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
        checkHoverCursorAndPosterIsolation(host);
    }
    return 0;
}
