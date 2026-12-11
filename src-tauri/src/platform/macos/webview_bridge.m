#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <WebKit/WebKit.h>
#import <stddef.h>
#import <stdint.h>

typedef void (*KeylineBrowserEventCallback)(const char *event_json_utf8);

typedef void (*KeylineWkEvalCallback)(
    void *ctx,
    const char *result_json_utf8,
    const char *error_utf8
);

typedef void (*KeylineWkSnapshotCallback)(
    void *ctx,
    const unsigned char *png_bytes,
    size_t len,
    const char *error_utf8
);

static KeylineBrowserEventCallback gEventCallback = NULL;

static void keyline_emit_browser_event(NSDictionary *payload) {
    KeylineBrowserEventCallback cb = gEventCallback;
    if (cb == NULL || payload == nil) {
        return;
    }
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:0 error:&err];
    if (data == nil || err != nil) {
        return;
    }
    NSString *jsonStr = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (jsonStr != nil) {
        cb(jsonStr.UTF8String);
    }
}

static NSString *keyline_serialize_js_result(id _Nullable result) {
    if (result == nil || result == [NSNull null]) {
        return @"null";
    }
    NSError *jsonError = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:result
                                                   options:NSJSONWritingFragmentsAllowed
                                                     error:&jsonError];
    if (data != nil && jsonError == nil) {
        NSString *encoded = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        if (encoded != nil) {
            return encoded;
        }
    }
    NSString *fallbackText = [result description] ?: @"";
    NSData *fallbackData = [NSJSONSerialization dataWithJSONObject:fallbackText
                                                           options:NSJSONWritingFragmentsAllowed
                                                             error:nil];
    if (fallbackData != nil) {
        NSString *encoded = [[NSString alloc] initWithData:fallbackData encoding:NSUTF8StringEncoding];
        if (encoded != nil) {
            return encoded;
        }
    }
    return @"null";
}

static BOOL keyline_is_safe_navigation_url(NSURL * _Nullable url, BOOL isMainFrame) {
    if (url == nil) {
        return NO;
    }
    NSString *scheme = url.scheme.lowercaseString;
    if (scheme.length == 0) {
        return NO;
    }
    if ([scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"] || [scheme isEqualToString:@"about"]) {
        return YES;
    }
    if (!isMainFrame && ([scheme isEqualToString:@"blob"] || [scheme isEqualToString:@"data"])) {
        return YES;
    }
    return NO;
}

@interface KeylineBackstageView : NSView
@end

@implementation KeylineBackstageView
- (NSView * _Nullable)hitTest:(NSPoint __unused)point {
    return nil;
}
@end

@class KeylineBrowserHost;

@interface KeylineTabDelegate : NSObject <WKNavigationDelegate, WKUIDelegate>
@property (nonatomic, copy) NSString *tabId;
@property (nonatomic, weak) WKWebView *webView;
@property (nonatomic, weak) KeylineBrowserHost *host;
@property (nonatomic, assign) BOOL observing;
- (instancetype)initWithTabId:(NSString *)tabId webView:(WKWebView *)webView host:(KeylineBrowserHost *)host;
- (void)startObserving;
- (void)stopObserving;
- (void)emitMeta;
@end

@interface KeylineBrowserHost : NSObject
@property (nonatomic, strong) NSMutableDictionary<NSString *, WKWebView *> *tabs;
@property (nonatomic, strong) NSMutableDictionary<NSString *, KeylineTabDelegate *> *delegates;
@property (nonatomic, weak) NSView *hostWebView;
@property (nonatomic, weak) NSWindow *hostWindow;
@property (nonatomic, strong) NSView *backstageView;
@property (nonatomic, copy, nullable) NSString *activeTabId;
@property (nonatomic, assign) BOOL viewportVisible;
@property (nonatomic, assign) NSRect viewportDomRect;
@property (nonatomic, strong, nullable) id localEventMonitor;
@property (nonatomic, assign) NSTimeInterval lastUserInteractTime;
@property (nonatomic, assign) BOOL observingHostFrame;
+ (instancetype)shared;
- (void)attachHostWebView:(NSView *)hostWv;
- (BOOL)isTabVisibleInViewport:(NSString *)tabId;
- (WKWebView * _Nullable)createTab:(NSString *)tabId urlString:(NSString *)urlString;
- (BOOL)navigateTab:(NSString *)tabId action:(NSString *)action urlString:(NSString * _Nullable)urlString;
- (void)closeTab:(NSString *)tabId;
- (void)closeAllTabs;
- (void)syncViewportWithHost:(NSView * _Nullable)hostWv
                     visible:(BOOL)visible
                           x:(double)x
                           y:(double)y
                       width:(double)width
                      height:(double)height
                 activeTabId:(NSString * _Nullable)activeTabId;
- (void)layoutTabs;
@end

static void *kKeylineTabKVOContext = &kKeylineTabKVOContext;

@implementation KeylineTabDelegate

- (instancetype)initWithTabId:(NSString *)tabId webView:(WKWebView *)webView host:(KeylineBrowserHost *)host {
    self = [super init];
    if (self != nil) {
        _tabId = [tabId copy];
        _webView = webView;
        _host = host;
        _observing = NO;
    }
    return self;
}

- (void)startObserving {
    if (_observing || _webView == nil) {
        return;
    }
    _observing = YES;
    NSArray<NSString *> *keys = @[@"title", @"URL", @"estimatedProgress", @"loading", @"canGoBack", @"canGoForward"];
    for (NSString *key in keys) {
        [_webView addObserver:self forKeyPath:key options:NSKeyValueObservingOptionNew context:kKeylineTabKVOContext];
    }
}

- (void)stopObserving {
    if (!_observing || _webView == nil) {
        _observing = NO;
        return;
    }
    _observing = NO;
    NSArray<NSString *> *keys = @[@"title", @"URL", @"estimatedProgress", @"loading", @"canGoBack", @"canGoForward"];
    for (NSString *key in keys) {
        @try {
            [_webView removeObserver:self forKeyPath:key context:kKeylineTabKVOContext];
        } @catch (NSException * __unused ex) {
        }
    }
}

- (void)dealloc {
    [self stopObserving];
}

- (void)emitMeta {
    WKWebView *wv = _webView;
    if (wv == nil || _tabId.length == 0) {
        return;
    }
    NSString *urlStr = wv.URL.absoluteString ?: @"";
    NSString *titleStr = wv.title ?: @"";
    NSDictionary *payload = @{
        @"type": @"meta",
        @"tabId": _tabId,
        @"url": urlStr,
        @"title": titleStr,
        @"isLoading": @(wv.isLoading),
        @"progress": @(wv.estimatedProgress),
        @"canGoBack": @(wv.canGoBack),
        @"canGoForward": @(wv.canGoForward),
    };
    keyline_emit_browser_event(payload);
}

- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary<NSKeyValueChangeKey, id> *)change
                       context:(void *)context {
    if (context == kKeylineTabKVOContext) {
        [self emitMeta];
        return;
    }
    [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    NSURL *targetURL = navigationAction.request.URL;
    BOOL isMainFrame = navigationAction.targetFrame == nil || navigationAction.targetFrame.isMainFrame;
    if (navigationAction.targetFrame == nil) {
        if (targetURL != nil && keyline_is_safe_navigation_url(targetURL, YES)) {
            NSString *urlStr = targetURL.absoluteString ?: @"";
            if (urlStr.length > 0 && ![urlStr isEqualToString:@"about:blank"]) {
                keyline_emit_browser_event(@{
                    @"type": @"new_tab",
                    @"parentTabId": _tabId ?: @"",
                    @"url": urlStr,
                });
            }
        }
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    if (!keyline_is_safe_navigation_url(targetURL, isMainFrame)) {
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    [self emitMeta];
}

- (void)webView:(WKWebView *)webView didCommitNavigation:(WKNavigation *)navigation {
    [self emitMeta];
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self emitMeta];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self emitMeta];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    [webView reload];
}

- (nullable WKWebView *)webView:(WKWebView *)webView
 createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
            forNavigationAction:(WKNavigationAction *)navigationAction
                 windowFeatures:(WKWindowFeatures *)windowFeatures {
    NSURL *targetURL = navigationAction.request.URL;
    if (targetURL != nil && keyline_is_safe_navigation_url(targetURL, YES)) {
        NSString *urlStr = targetURL.absoluteString ?: @"";
        if (urlStr.length > 0 && ![urlStr isEqualToString:@"about:blank"]) {
            keyline_emit_browser_event(@{
                @"type": @"new_tab",
                @"parentTabId": _tabId ?: @"",
                @"url": urlStr,
            });
        }
    }
    return nil;
}

- (void)webView:(WKWebView *)webView
runJavaScriptAlertPanelWithMessage:(NSString *)message
initiatedByFrame:(WKFrameInfo *)frame
completionHandler:(void (^)(void))completionHandler {
    if (![_host isTabVisibleInViewport:_tabId] || _host.hostWindow == nil) {
        completionHandler();
        return;
    }
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = webView.URL.host ?: @"网页提示";
    alert.informativeText = message ?: @"";
    [alert addButtonWithTitle:@"好"];
    [alert beginSheetModalForWindow:_host.hostWindow completionHandler:^(NSModalResponse __unused resp) {
        completionHandler();
    }];
}

- (void)webView:(WKWebView *)webView
runJavaScriptConfirmPanelWithMessage:(NSString *)message
initiatedByFrame:(WKFrameInfo *)frame
completionHandler:(void (^)(BOOL))completionHandler {
    if (![_host isTabVisibleInViewport:_tabId] || _host.hostWindow == nil) {
        completionHandler(NO);
        return;
    }
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = webView.URL.host ?: @"网页确认";
    alert.informativeText = message ?: @"";
    [alert addButtonWithTitle:@"确定"];
    [alert addButtonWithTitle:@"取消"];
    [alert beginSheetModalForWindow:_host.hostWindow completionHandler:^(NSModalResponse resp) {
        completionHandler(resp == NSAlertFirstButtonReturn);
    }];
}

- (void)webView:(WKWebView *)webView
runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt
defaultText:(nullable NSString *)defaultText
initiatedByFrame:(WKFrameInfo *)frame
completionHandler:(void (^)(NSString * _Nullable))completionHandler {
    if (![_host isTabVisibleInViewport:_tabId] || _host.hostWindow == nil) {
        completionHandler(nil);
        return;
    }
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = webView.URL.host ?: @"网页输入";
    alert.informativeText = prompt ?: @"";
    [alert addButtonWithTitle:@"确定"];
    [alert addButtonWithTitle:@"取消"];
    NSTextField *input = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 260, 24)];
    input.stringValue = defaultText ?: @"";
    alert.accessoryView = input;
    [alert beginSheetModalForWindow:_host.hostWindow completionHandler:^(NSModalResponse resp) {
        completionHandler(resp == NSAlertFirstButtonReturn ? input.stringValue : nil);
    }];
}

@end

@implementation KeylineBrowserHost

+ (instancetype)shared {
    static KeylineBrowserHost *instance = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        instance = [[KeylineBrowserHost alloc] init];
    });
    return instance;
}

- (instancetype)init {
    self = [super init];
    if (self != nil) {
        _tabs = [NSMutableDictionary dictionary];
        _delegates = [NSMutableDictionary dictionary];
        _viewportVisible = NO;
        _viewportDomRect = NSZeroRect;
        _lastUserInteractTime = 0;
        _observingHostFrame = NO;
    }
    return self;
}

- (void)ensureLocalEventMonitor {
    if (_localEventMonitor != nil) {
        return;
    }
    __weak KeylineBrowserHost *weakSelf = self;
    NSEventMask mask = NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown | NSEventMaskKeyDown;
    _localEventMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask handler:^NSEvent * _Nullable(NSEvent *event) {
        KeylineBrowserHost *strongSelf = weakSelf;
        if (strongSelf == nil || !strongSelf.viewportVisible || strongSelf.activeTabId == nil) {
            return event;
        }
        NSWindow *hostWin = strongSelf.hostWindow;
        if (hostWin == nil || event.window != hostWin) {
            return event;
        }
        WKWebView *activeWv = strongSelf.tabs[strongSelf.activeTabId];
        if (activeWv == nil || activeWv.hidden || activeWv.superview == strongSelf.backstageView) {
            return event;
        }
        BOOL targetsWebView = NO;
        if (event.type == NSEventTypeLeftMouseDown || event.type == NSEventTypeRightMouseDown) {
            NSPoint ptInWv = [activeWv convertPoint:event.locationInWindow fromView:nil];
            targetsWebView = NSPointInRect(ptInWv, activeWv.bounds);
        } else if (event.type == NSEventTypeKeyDown) {
            NSResponder *fr = hostWin.firstResponder;
            if (fr == activeWv || ([fr isKindOfClass:[NSView class]] && [(NSView *)fr isDescendantOf:activeWv])) {
                NSEventModifierFlags mods = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
                if (mods == NSEventModifierFlagCommand) {
                    NSString *chars = event.charactersIgnoringModifiers.lowercaseString;
                    if ([chars isEqualToString:@"t"]
                        || [chars isEqualToString:@"w"]
                        || [chars isEqualToString:@"l"]
                        || [chars isEqualToString:@"r"]
                        || [chars isEqualToString:@"k"]
                        || [chars isEqualToString:@"["]
                        || [chars isEqualToString:@"]"]
                        || [chars isEqualToString:@"1"]
                        || [chars isEqualToString:@"2"]
                        || [chars isEqualToString:@"3"]
                        || [chars isEqualToString:@"4"]
                        || [chars isEqualToString:@"5"]) {
                        if ([chars isEqualToString:@"r"]) {
                            [activeWv reload];
                            return nil;
                        }
                        if ([chars isEqualToString:@"["]) {
                            if (activeWv.canGoBack) [activeWv goBack];
                            return nil;
                        }
                        if ([chars isEqualToString:@"]"]) {
                            if (activeWv.canGoForward) [activeWv goForward];
                            return nil;
                        }
                        if (strongSelf.hostWebView != nil && ([chars isEqualToString:@"l"] || [chars isEqualToString:@"k"])) {
                            [hostWin makeFirstResponder:strongSelf.hostWebView];
                        }
                        keyline_emit_browser_event(@{
                            @"type": @"shortcut",
                            @"key": chars,
                            @"tabId": strongSelf.activeTabId ?: @"",
                        });
                        return nil;
                    }
                }
                targetsWebView = YES;
            }
        }
        if (targetsWebView) {
            NSTimeInterval now = [NSDate timeIntervalSinceReferenceDate];
            if (now - strongSelf.lastUserInteractTime >= 0.25) {
                strongSelf.lastUserInteractTime = now;
                NSString *tid = [strongSelf.activeTabId copy];
                if (tid.length > 0) {
                    keyline_emit_browser_event(@{
                        @"type": @"user_interact",
                        @"tabId": tid,
                    });
                }
            }
        }
        return event;
    }];
}

- (void)hostViewFrameDidChange:(NSNotification * __unused)note {
    [self layoutTabs];
}

- (void)attachHostWebView:(NSView *)hostWv {
    if (hostWv == nil) {
        return;
    }
    NSView *prevHost = _hostWebView;
    if (prevHost != hostWv) {
        if (_observingHostFrame && prevHost != nil) {
            [[NSNotificationCenter defaultCenter] removeObserver:self
                                                            name:NSViewFrameDidChangeNotification
                                                          object:prevHost];
            _observingHostFrame = NO;
        }
        _hostWebView = hostWv;
        _hostWindow = hostWv.window;
        [hostWv setPostsFrameChangedNotifications:YES];
        [[NSNotificationCenter defaultCenter] addObserver:self
                                                 selector:@selector(hostViewFrameDidChange:)
                                                     name:NSViewFrameDidChangeNotification
                                                   object:hostWv];
        _observingHostFrame = YES;
    } else if (_hostWindow == nil && hostWv.window != nil) {
        _hostWindow = hostWv.window;
    }

    NSView *superview = hostWv.superview;
    if (superview != nil) {
        if (_backstageView == nil) {
            _backstageView = [[KeylineBackstageView alloc] initWithFrame:NSMakeRect(-20000, -20000, 1280, 800)];
            _backstageView.wantsLayer = YES;
            _backstageView.alphaValue = 1.0;
            _backstageView.hidden = NO;
        }
        if (_backstageView.superview != superview) {
            [_backstageView removeFromSuperview];
            [superview addSubview:_backstageView positioned:NSWindowBelow relativeTo:hostWv];
        }
    }
    [self ensureLocalEventMonitor];
}

- (BOOL)isTabVisibleInViewport:(NSString *)tabId {
    if (!_viewportVisible || tabId == nil || _activeTabId == nil) {
        return NO;
    }
    if (![tabId isEqualToString:_activeTabId]) {
        return NO;
    }
    return _viewportDomRect.size.width >= 4.0 && _viewportDomRect.size.height >= 4.0;
}

- (WKWebView * _Nullable)createTab:(NSString *)tabId urlString:(NSString *)urlString {
    if (tabId.length == 0) {
        return nil;
    }
    WKWebView *existing = _tabs[tabId];
    if (existing != nil) {
        if (urlString.length > 0) {
            NSURL *url = [NSURL URLWithString:urlString];
            if (url != nil) {
                [existing loadRequest:[NSURLRequest requestWithURL:url]];
            }
        }
        return existing;
    }

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    config.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
    config.defaultWebpagePreferences.allowsContentJavaScript = YES;
    config.preferences.javaScriptCanOpenWindowsAutomatically = YES;
    config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
    config.applicationNameForUserAgent = @"Version/18.0 Safari/605.1.15";

    NSRect initialFrame = _backstageView != nil ? _backstageView.bounds : NSMakeRect(0, 0, 1280, 800);
    if (initialFrame.size.width < 100 || initialFrame.size.height < 100) {
        initialFrame = NSMakeRect(0, 0, 1280, 800);
    }

    WKWebView *wv = [[WKWebView alloc] initWithFrame:initialFrame configuration:config];
    wv.allowsBackForwardNavigationGestures = YES;
    wv.allowsMagnification = YES;
    if ([wv respondsToSelector:@selector(setInspectable:)]) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
        [(id)wv setValue:@YES forKey:@"inspectable"];
#pragma clang diagnostic pop
    }

    KeylineTabDelegate *delegate = [[KeylineTabDelegate alloc] initWithTabId:tabId webView:wv host:self];
    wv.navigationDelegate = delegate;
    wv.UIDelegate = delegate;
    [delegate startObserving];

    _tabs[tabId] = wv;
    _delegates[tabId] = delegate;

    if (_backstageView != nil) {
        [_backstageView addSubview:wv];
    }

    if (urlString.length > 0) {
        NSURL *url = [NSURL URLWithString:urlString];
        if (url != nil) {
            [wv loadRequest:[NSURLRequest requestWithURL:url]];
        }
    }

    [self layoutTabs];
    [delegate emitMeta];
    return wv;
}

- (BOOL)navigateTab:(NSString *)tabId action:(NSString *)action urlString:(NSString * _Nullable)urlString {
    WKWebView *wv = _tabs[tabId];
    if (wv == nil) {
        return NO;
    }
    if ([action isEqualToString:@"url"]) {
        if (urlString.length == 0) {
            return NO;
        }
        NSURL *url = [NSURL URLWithString:urlString];
        if (url == nil) {
            return NO;
        }
        [wv loadRequest:[NSURLRequest requestWithURL:url]];
        return YES;
    }
    if ([action isEqualToString:@"back"]) {
        if (wv.canGoBack) {
            [wv goBack];
        }
        return YES;
    }
    if ([action isEqualToString:@"forward"]) {
        if (wv.canGoForward) {
            [wv goForward];
        }
        return YES;
    }
    if ([action isEqualToString:@"stop"]) {
        [wv stopLoading];
        return YES;
    }
    // reload
    [wv reload];
    return YES;
}

- (void)closeTab:(NSString *)tabId {
    if (tabId.length == 0) {
        return;
    }
    KeylineTabDelegate *delegate = _delegates[tabId];
    WKWebView *wv = _tabs[tabId];
    if (delegate != nil) {
        [delegate stopObserving];
        [_delegates removeObjectForKey:tabId];
    }
    if (wv != nil) {
        if (_hostWindow != nil && _hostWebView != nil) {
            NSResponder *fr = _hostWindow.firstResponder;
            if (fr == wv || ([fr isKindOfClass:[NSView class]] && [(NSView *)fr isDescendantOf:wv])) {
                [_hostWindow makeFirstResponder:_hostWebView];
            }
        }
        wv.navigationDelegate = nil;
        wv.UIDelegate = nil;
        [wv stopLoading];
        [wv removeFromSuperview];
        [_tabs removeObjectForKey:tabId];
    }
    if (_activeTabId != nil && [_activeTabId isEqualToString:tabId]) {
        _activeTabId = nil;
    }
}

- (void)closeAllTabs {
    NSArray<NSString *> *allIds = [_tabs.allKeys copy];
    for (NSString *tid in allIds) {
        [self closeTab:tid];
    }
}

- (void)syncViewportWithHost:(NSView * _Nullable)hostWv
                     visible:(BOOL)visible
                           x:(double)x
                           y:(double)y
                       width:(double)width
                      height:(double)height
                 activeTabId:(NSString * _Nullable)activeTabId {
    if (hostWv != nil) {
        [self attachHostWebView:hostWv];
    }
    _viewportVisible = visible;
    _viewportDomRect = NSMakeRect((CGFloat)x, (CGFloat)y, (CGFloat)width, (CGFloat)height);
    _activeTabId = (activeTabId != nil && activeTabId.length > 0) ? [activeTabId copy] : nil;
    [self layoutTabs];
}

- (void)layoutTabs {
    NSView *hostWv = _hostWebView;
    if (hostWv == nil || hostWv.superview == nil) {
        return;
    }
    NSView *superview = hostWv.superview;
    NSRect hostFrame = hostWv.frame;
    if (_backstageView == nil) {
        _backstageView = [[KeylineBackstageView alloc] initWithFrame:NSMakeRect(-20000, -20000, 1280, 800)];
        _backstageView.wantsLayer = YES;
        _backstageView.alphaValue = 1.0;
        _backstageView.hidden = NO;
    }
    if (_backstageView.superview != superview) {
        [_backstageView removeFromSuperview];
        [superview addSubview:_backstageView positioned:NSWindowBelow relativeTo:hostWv];
    }
    CGFloat backstageW = MAX(hostFrame.size.width, 1024.0);
    CGFloat backstageH = MAX(hostFrame.size.height, 720.0);
    NSRect desiredBackstage = NSMakeRect(-20000.0, -20000.0, backstageW, backstageH);
    if (!NSEqualRects(_backstageView.frame, desiredBackstage)) {
        _backstageView.frame = desiredBackstage;
    }

    BOOL showActive = _viewportVisible
        && _activeTabId != nil
        && _tabs[_activeTabId] != nil
        && _viewportDomRect.size.width >= 4.0
        && _viewportDomRect.size.height >= 4.0;

    NSRect targetFrame = NSZeroRect;
    if (showActive) {
        if (superview.isFlipped) {
            targetFrame = NSMakeRect(
                hostFrame.origin.x + _viewportDomRect.origin.x,
                hostFrame.origin.y + _viewportDomRect.origin.y,
                _viewportDomRect.size.width,
                _viewportDomRect.size.height
            );
        } else {
            CGFloat hostTop = hostFrame.origin.y + hostFrame.size.height;
            targetFrame = NSMakeRect(
                hostFrame.origin.x + _viewportDomRect.origin.x,
                hostTop - _viewportDomRect.origin.y - _viewportDomRect.size.height,
                _viewportDomRect.size.width,
                _viewportDomRect.size.height
            );
        }
    }

    NSArray<NSString *> *keys = [_tabs.allKeys copy];
    for (NSString *tid in keys) {
        WKWebView *wv = _tabs[tid];
        if (wv == nil) {
            continue;
        }
        BOOL isActiveVisible = showActive && [tid isEqualToString:_activeTabId];
        if (isActiveVisible) {
            if (wv.superview != superview) {
                [wv removeFromSuperview];
                [superview addSubview:wv positioned:NSWindowAbove relativeTo:hostWv];
            } else {
                NSArray<NSView *> *subs = superview.subviews;
                NSUInteger hostIdx = [subs indexOfObject:hostWv];
                NSUInteger wvIdx = [subs indexOfObject:wv];
                if (hostIdx != NSNotFound && wvIdx != NSNotFound && wvIdx < hostIdx) {
                    [wv removeFromSuperview];
                    [superview addSubview:wv positioned:NSWindowAbove relativeTo:hostWv];
                }
            }
            if (!NSEqualRects(wv.frame, targetFrame)) {
                wv.frame = targetFrame;
            }
            wv.hidden = NO;
            wv.alphaValue = 1.0;
        } else {
            if (wv.superview != _backstageView) {
                if (_hostWindow != nil) {
                    NSResponder *fr = _hostWindow.firstResponder;
                    if (fr == wv || ([fr isKindOfClass:[NSView class]] && [(NSView *)fr isDescendantOf:wv])) {
                        [_hostWindow makeFirstResponder:hostWv];
                    }
                }
                [wv removeFromSuperview];
                [_backstageView addSubview:wv];
            }
            NSRect bgFrame = _backstageView.bounds;
            if (!NSEqualRects(wv.frame, bgFrame)) {
                wv.frame = bgFrame;
            }
            wv.hidden = NO;
            wv.alphaValue = 1.0;
        }
    }
}

@end

// ===== C ABI entry points =====

void keyline_browser_set_event_callback(KeylineBrowserEventCallback cb) {
    gEventCallback = cb;
}

void keyline_browser_attach_host(void *host_wkwebview) {
    if (host_wkwebview == NULL) {
        return;
    }
    NSView *hostView = (__bridge NSView *)host_wkwebview;
    void (^work)(void) = ^{
        [[KeylineBrowserHost shared] attachHostWebView:hostView];
    };
    if ([NSThread isMainThread]) {
        work();
    } else {
        dispatch_async(dispatch_get_main_queue(), work);
    }
}

void keyline_browser_create_tab(void *host_wkwebview, const char *tab_id_utf8, const char *url_utf8) {
    if (tab_id_utf8 == NULL) {
        return;
    }
    NSString *tabId = [NSString stringWithUTF8String:tab_id_utf8];
    NSString *urlStr = url_utf8 != NULL ? [NSString stringWithUTF8String:url_utf8] : @"";
    NSView *hostView = host_wkwebview != NULL ? (__bridge NSView *)host_wkwebview : nil;
    if (tabId == nil) {
        return;
    }
    void (^work)(void) = ^{
        KeylineBrowserHost *host = [KeylineBrowserHost shared];
        if (hostView != nil) {
            [host attachHostWebView:hostView];
        }
        [host createTab:tabId urlString:urlStr ?: @""];
    };
    if ([NSThread isMainThread]) {
        work();
    } else {
        dispatch_async(dispatch_get_main_queue(), work);
    }
}

void keyline_browser_navigate_tab(
    const char *tab_id_utf8,
    const char *action_utf8,
    const char *url_utf8
) {
    if (tab_id_utf8 == NULL || action_utf8 == NULL) {
        return;
    }
    NSString *tabId = [NSString stringWithUTF8String:tab_id_utf8];
    NSString *action = [NSString stringWithUTF8String:action_utf8];
    NSString *urlStr = url_utf8 != NULL ? [NSString stringWithUTF8String:url_utf8] : nil;
    if (tabId == nil || action == nil) {
        return;
    }
    void (^work)(void) = ^{
        [[KeylineBrowserHost shared] navigateTab:tabId action:action urlString:urlStr];
    };
    if ([NSThread isMainThread]) {
        work();
    } else {
        dispatch_async(dispatch_get_main_queue(), work);
    }
}

void keyline_browser_close_tab(const char *tab_id_utf8) {
    if (tab_id_utf8 == NULL) {
        return;
    }
    NSString *tabId = [NSString stringWithUTF8String:tab_id_utf8];
    if (tabId == nil) {
        return;
    }
    void (^work)(void) = ^{
        [[KeylineBrowserHost shared] closeTab:tabId];
    };
    if ([NSThread isMainThread]) {
        work();
    } else {
        dispatch_async(dispatch_get_main_queue(), work);
    }
}

void keyline_browser_close_all_tabs(void) {
    void (^work)(void) = ^{
        [[KeylineBrowserHost shared] closeAllTabs];
    };
    if ([NSThread isMainThread]) {
        work();
    } else {
        dispatch_async(dispatch_get_main_queue(), work);
    }
}

void keyline_browser_sync_viewport(
    void *host_wkwebview,
    int visible,
    double x,
    double y,
    double width,
    double height,
    const char *active_tab_id_utf8
) {
    NSView *hostView = host_wkwebview != NULL ? (__bridge NSView *)host_wkwebview : nil;
    NSString *activeTabId = active_tab_id_utf8 != NULL ? [NSString stringWithUTF8String:active_tab_id_utf8] : nil;
    void (^work)(void) = ^{
        [[KeylineBrowserHost shared] syncViewportWithHost:hostView
                                                  visible:(visible != 0)
                                                        x:x
                                                        y:y
                                                    width:width
                                                   height:height
                                              activeTabId:activeTabId];
    };
    if ([NSThread isMainThread]) {
        work();
    } else {
        dispatch_async(dispatch_get_main_queue(), work);
    }
}

void keyline_browser_eval_tab(
    const char *tab_id_utf8,
    const char *script_utf8,
    void *ctx,
    KeylineWkEvalCallback cb
) {
    if (cb == NULL) {
        return;
    }
    if (tab_id_utf8 == NULL || script_utf8 == NULL) {
        cb(ctx, NULL, "Tab ID or script pointer is null");
        return;
    }
    NSString *tabId = [NSString stringWithUTF8String:tab_id_utf8];
    NSString *script = [NSString stringWithUTF8String:script_utf8];
    if (tabId == nil || script == nil) {
        cb(ctx, NULL, "Tab ID or script is not valid UTF-8");
        return;
    }

    void (^runEval)(void) = ^{
        WKWebView *wv = [KeylineBrowserHost shared].tabs[tabId];
        if (wv == nil) {
            cb(ctx, NULL, "Target browser tab does not exist");
            return;
        }
        [wv evaluateJavaScript:script completionHandler:^(id _Nullable result, NSError * _Nullable error) {
            @autoreleasepool {
                if (error != nil) {
                    NSString *errText = error.localizedDescription ?: @"JavaScript evaluation failed";
                    cb(ctx, NULL, errText.UTF8String);
                    return;
                }
                NSString *jsonStr = keyline_serialize_js_result(result);
                cb(ctx, jsonStr.UTF8String, NULL);
            }
        }];
    };

    if ([NSThread isMainThread]) {
        runEval();
    } else {
        dispatch_async(dispatch_get_main_queue(), runEval);
    }
}

void keyline_browser_snapshot_tab(
    const char *tab_id_utf8,
    void *ctx,
    KeylineWkSnapshotCallback cb
) {
    if (cb == NULL) {
        return;
    }
    if (tab_id_utf8 == NULL) {
        cb(ctx, NULL, 0, "Tab ID pointer is null");
        return;
    }
    NSString *tabId = [NSString stringWithUTF8String:tab_id_utf8];
    if (tabId == nil) {
        cb(ctx, NULL, 0, "Tab ID is not valid UTF-8");
        return;
    }

    void (^runSnapshot)(void) = ^{
        WKWebView *wv = [KeylineBrowserHost shared].tabs[tabId];
        if (wv == nil) {
            cb(ctx, NULL, 0, "Target browser tab does not exist");
            return;
        }
        WKSnapshotConfiguration *config = [[WKSnapshotConfiguration alloc] init];
        [wv takeSnapshotWithConfiguration:config completionHandler:^(NSImage * _Nullable image, NSError * _Nullable error) {
            @autoreleasepool {
                if (error != nil || image == nil) {
                    NSString *errText = error.localizedDescription ?: @"Failed to capture WKWebView snapshot";
                    cb(ctx, NULL, 0, errText.UTF8String);
                    return;
                }
                NSData *pngData = nil;
                CGImageRef cgImage = [image CGImageForProposedRect:NULL context:nil hints:nil];
                if (cgImage != NULL) {
                    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:cgImage];
                    pngData = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                }
                if (pngData == nil) {
                    NSData *tiff = [image TIFFRepresentation];
                    if (tiff != nil) {
                        NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:tiff];
                        pngData = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                    }
                }
                if (pngData != nil && pngData.length > 0) {
                    cb(ctx, (const unsigned char *)pngData.bytes, (size_t)pngData.length, NULL);
                } else {
                    cb(ctx, NULL, 0, "Failed to encode WKWebView snapshot as PNG");
                }
            }
        }];
    };

    if ([NSThread isMainThread]) {
        runSnapshot();
    } else {
        dispatch_async(dispatch_get_main_queue(), runSnapshot);
    }
}
