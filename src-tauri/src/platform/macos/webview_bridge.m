#import <AppKit/AppKit.h>
#import <CommonCrypto/CommonDigest.h>
#import <Foundation/Foundation.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>
#import <stddef.h>
#import <stdint.h>
#include <stdbool.h>
#import <os/lock.h>

extern bool keyline_is_english(void);
#define KL_TR(zh, en) (keyline_is_english() ? (en) : (zh))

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

static void keyline_enable_clips_to_bounds(NSView * _Nullable view) {
    if (view != nil && [view respondsToSelector:@selector(setClipsToBounds:)]) {
        view.clipsToBounds = YES;
    }
}

@interface KeylineBackstageWindow : NSWindow
@end

@implementation KeylineBackstageWindow
- (BOOL)canBecomeKeyWindow {
    return NO;
}
- (BOOL)canBecomeMainWindow {
    return NO;
}
@end

@interface KeylineBackstageView : NSView
@end

@implementation KeylineBackstageView
- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (self != nil) {
        keyline_enable_clips_to_bounds(self);
    }
    return self;
}

- (NSView * _Nullable)hitTest:(NSPoint __unused)point {
    return nil;
}
@end

@class KeylineBrowserHost;

@interface KeylineBrowserWebView : WKWebView
@property (nonatomic, weak) KeylineBrowserHost *browserHost;
@end

@interface KeylineHostTrackingProxy : NSObject
@property (nonatomic, weak) KeylineBrowserHost *host;
@property (nonatomic, weak) id targetOwner;
@property (nonatomic, assign) BOOL pointerOccluded;
- (instancetype)initWithHost:(KeylineBrowserHost *)host targetOwner:(id)targetOwner;
@end

static const NSTimeInterval kBackgroundTabIdleSeconds = 60;

@interface KeylineTabDelegate : NSObject <WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler>
@property (nonatomic, assign) BOOL preview;
@property (nonatomic, copy, nullable) NSString *profileId;
- (void)keepPreview;
- (void)keepAfterGesture;
- (void)noteUserInteraction;
@property (nonatomic, copy) NSString *tabId;
@property (nonatomic, copy, nullable) NSString *parentTabId;
@property (nonatomic, weak) WKWebView *webView;
@property (nonatomic, weak) KeylineBrowserHost *host;
@property (nonatomic, assign) BOOL observing;
@property (nonatomic, strong, nullable) NSTimer *idleTimer;
@property (nonatomic, assign) BOOL detached;
@property (nonatomic, assign) BOOL documentLost;
@property (nonatomic, assign) NSUInteger documentGeneration;
@property (nonatomic, assign) NSTimeInterval lastAutoReload;
@property (nonatomic, assign) NSTimeInterval lastUserInteractTime;
@property (nonatomic, assign) BOOL sentGestureKeep;
@property (nonatomic, copy, nullable) NSString *lastFaviconHintUrl;
@property (nonatomic, copy, nullable) NSString *passkeyToken;
@property (nonatomic, assign) NSTimeInterval lastPasskeyNoticeTime;
- (instancetype)initWithTabId:(NSString *)tabId webView:(WKWebView *)webView host:(KeylineBrowserHost *)host;
- (void)startObserving;
- (void)stopObserving;
- (void)emitMeta;
- (void)captureFaviconHints;
- (void)cancelIdleTimer;
- (void)scheduleIdleTimer;
- (void)prepareForAccess;
- (void)recoverDocumentIfNeeded;
- (BOOL)prepareForDocumentAccess;
@end

@interface KeylineBrowserHost : NSObject
@property (nonatomic, strong) NSMutableDictionary<NSString *, WKWebView *> *tabs;
@property (nonatomic, strong) NSMutableDictionary<NSString *, KeylineTabDelegate *> *delegates;
@property (nonatomic, weak) NSView *hostWebView;
@property (nonatomic, weak) NSWindow *hostWindow;
@property (nonatomic, strong) NSWindow *backstageWindow;
@property (nonatomic, strong) NSView *backstageView;
@property (nonatomic, copy, nullable) NSString *activeTabId;
@property (nonatomic, assign) BOOL viewportVisible;
@property (nonatomic, assign) NSRect viewportDomRect;
@property (nonatomic, strong, nullable) id localEventMonitor;
@property (nonatomic, assign) BOOL observingHostFrame;
@property (nonatomic, strong) NSMapTable<NSTrackingArea *, NSTrackingArea *> *hostTrackingWrappers;
@property (nonatomic, strong) NSMapTable<NSTrackingArea *, KeylineHostTrackingProxy *> *hostTrackingProxies;
+ (instancetype)shared;
- (NSView *)ensureBackstageView;
- (void)attachHostWebView:(NSView *)hostWv;
- (BOOL)isTabVisibleInViewport:(NSString *)tabId;
- (BOOL)isWindowPointOccludedByActiveTab:(NSPoint)windowPoint;
- (NSTrackingArea *)wrapHostTrackingAreaIfNeeded:(NSTrackingArea *)area;
- (NSTrackingArea *)unwrapHostTrackingAreaIfNeeded:(NSTrackingArea *)area;
- (WKWebView * _Nullable)createTab:(NSString *)tabId urlString:(NSString *)urlString profileId:(NSString * _Nullable)profileId preview:(BOOL)preview;
- (WKWebView * _Nullable)createPopupTabWithConfiguration:(WKWebViewConfiguration *)configuration
                                             parentTabId:(NSString *)parentTabId
                                              initialUrl:(NSString *)urlString;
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

static NSString * const kPasskeyObserverJsTemplate =
    @"(() => {"
    @"  if (!window.isSecureContext) return;"
    @"  const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.keylinePasskey;"
    @"  if (!handler || typeof handler.postMessage !== 'function') return;"
    @"  const post = handler.postMessage.bind(handler);"
    @"  const token = '__TOKEN__';"
    @"  const notify = (action) => {"
    @"    try { post({ token, action }); } catch (_) {}"
    @"  };"
    @"  const proto = (typeof CredentialsContainer !== 'undefined' && CredentialsContainer.prototype)"
    @"    ? CredentialsContainer.prototype"
    @"    : (navigator.credentials ? Object.getPrototypeOf(navigator.credentials) : null);"
    @"  if (!proto) return;"
    @"  const shouldReport = (err, signal) => {"
    @"    if (signal && signal.aborted) return false;"
    @"    const name = err && typeof err === 'object' ? String(err.name || '') : '';"
    @"    if (name === 'AbortError' || name === 'InvalidStateError' || name === 'TypeError') return false;"
    @"    const msg = err && typeof err === 'object' ? String(err.message || '') : '';"
    @"    if (name === 'NotAllowedError' && /not focused/i.test(msg)) return false;"
    @"    return true;"
    @"  };"
    @"  const wrap = (method) => {"
    @"    const orig = proto[method];"
    @"    if (typeof orig !== 'function') return;"
    @"    const wrapped = function(options) {"
    @"      const isPasskey = Boolean(options && typeof options === 'object' && options.publicKey && typeof options.publicKey === 'object');"
    @"      const mediation = isPasskey ? options.mediation : undefined;"
    @"      const interactive = isPasskey && mediation !== 'conditional' && mediation !== 'silent';"
    @"      const signal = isPasskey && options.signal && typeof options.signal === 'object' ? options.signal : null;"
    @"      let result;"
    @"      try {"
    @"        result = orig.apply(this, arguments);"
    @"      } catch (err) {"
    @"        if (interactive && shouldReport(err, signal)) notify(method);"
    @"        throw err;"
    @"      }"
    @"      if (interactive && result && typeof result.then === 'function') {"
    @"        result.then(null, (err) => {"
    @"          if (shouldReport(err, signal)) notify(method);"
    @"        });"
    @"      }"
    @"      return result;"
    @"    };"
    @"    try {"
    @"      Object.defineProperty(proto, method, { value: wrapped, configurable: true, writable: true });"
    @"    } catch (_) {}"
    @"  };"
    @"  wrap('get');"
    @"  wrap('create');"
    @"})();";

@implementation KeylineTabDelegate

- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message {
    if (message.webView != _webView) {
        return;
    }
    if ([message.name isEqualToString:@"keepPreview"]) {
        [self keepPreview];
        return;
    }
    if ([message.name isEqualToString:@"keylinePasskey"]) {
        if (_passkeyToken.length == 0 || ![message.body isKindOfClass:[NSDictionary class]]) {
            return;
        }
        NSDictionary *body = (NSDictionary *)message.body;
        NSString *token = [body[@"token"] isKindOfClass:[NSString class]] ? body[@"token"] : nil;
        NSString *action = [body[@"action"] isKindOfClass:[NSString class]] ? body[@"action"] : nil;
        if (![token isEqualToString:_passkeyToken]) {
            return;
        }
        if (![action isEqualToString:@"get"] && ![action isEqualToString:@"create"]) {
            return;
        }
        if (![_host isTabVisibleInViewport:_tabId]) {
            return;
        }
        NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
        if (_lastPasskeyNoticeTime > 0 && now - _lastPasskeyNoticeTime < 1.0) {
            return;
        }
        _lastPasskeyNoticeTime = now;
        keyline_emit_browser_event(@{
            @"type": @"passkey_unsupported",
            @"tabId": _tabId ?: @"",
            @"action": action,
        });
    }
}

- (void)keepPreview {
    if (!_preview) return;
    _preview = NO;
    _sentGestureKeep = YES;
    keyline_emit_browser_event(@{@"type": @"user_interact", @"tabId": _tabId});
}

- (void)keepAfterGesture {
    if (_preview) {
        [self keepPreview];
        return;
    }
    // Scrolling or navigating protects the tab without pausing the agent.
    if (_sentGestureKeep) return;
    _sentGestureKeep = YES;
    keyline_emit_browser_event(@{@"type": @"user_edit", @"tabId": _tabId});
}

- (void)noteUserInteraction {
    if (_preview) {
        [self keepPreview];
        return;
    }
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (_lastUserInteractTime && now - _lastUserInteractTime < 0.25) return;
    _lastUserInteractTime = now;
    keyline_emit_browser_event(@{@"type": @"user_interact", @"tabId": _tabId});
}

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
    [self cancelIdleTimer];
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

- (void)cancelIdleTimer {
    [_idleTimer invalidate];
    _idleTimer = nil;
}

// Keep the actual WKWebView (including navigation history and unsaved edits).
// WebKit can suspend an idle view only after it leaves the window hierarchy.
- (void)detachFromBackstage {
    [self cancelIdleTimer];
    _detached = YES;
    [_webView removeFromSuperview];
}

- (void)checkIdle:(NSTimer *)timer {
    WKWebView *wv = _webView;
    if (_idleTimer != timer || !wv || wv.superview != _host.backstageView) return;
    if (wv.isLoading) {
        [self scheduleIdleTimer];
        return;
    }
    if (_documentLost) {
        [self detachFromBackstage];
        return;
    }
    __weak KeylineTabDelegate *weakSelf = self;
    [wv requestMediaPlaybackStateWithCompletionHandler:^(WKMediaPlaybackState state) {
        KeylineTabDelegate *tab = weakSelf;
        WKWebView *view = tab.webView;
        // An eval, navigation, reveal or close supersedes this asynchronous check.
        if (tab.idleTimer != timer || !view || view.superview != tab.host.backstageView) return;
        if (view.isLoading || state == WKMediaPlaybackStatePlaying ||
            view.cameraCaptureState != WKMediaCaptureStateNone ||
            view.microphoneCaptureState != WKMediaCaptureStateNone) {
            [tab scheduleIdleTimer];
            return;
        }
        [tab detachFromBackstage];
    }];
}

- (void)scheduleIdleTimer {
    [self cancelIdleTimer];
    if (_detached || !_webView || _webView.superview != _host.backstageView) return;
    __weak KeylineTabDelegate *weakSelf = self;
    _idleTimer = [NSTimer timerWithTimeInterval:kBackgroundTabIdleSeconds repeats:NO block:^(NSTimer *timer) {
        [weakSelf checkIdle:timer];
    }];
    [[NSRunLoop mainRunLoop] addTimer:_idleTimer forMode:NSRunLoopCommonModes];
}

- (void)prepareForAccess {
    if (_detached) {
        _detached = NO;
        [_host layoutTabs];
    }
    [self scheduleIdleTimer];
}

- (void)recoverDocumentIfNeeded {
    // A crashing page or a failed reload must not turn the host's readyState
    // polling into a reload loop. Explicit user navigation still works.
    if (!_documentLost || _webView.isLoading) return;
    NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
    if (_lastAutoReload && now - _lastAutoReload < kBackgroundTabIdleSeconds) return;
    _lastAutoReload = now;
    [_webView reload];
}

- (BOOL)prepareForDocumentAccess {
    [self prepareForAccess];
    if (!_documentLost) return YES;
    // Never queue an action intended for the previous document on its replacement.
    [self recoverDocumentIfNeeded];
    return NO;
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
        @"documentLost": @(_documentLost),
        @"documentGeneration": @(_documentGeneration),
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

- (void)captureFaviconHints {
    WKWebView *wv = _webView;
    if (wv == nil || _tabId.length == 0) {
        return;
    }
    NSURL *url = wv.URL;
    if (url == nil) {
        return;
    }
    NSString *scheme = url.scheme.lowercaseString;
    if (![scheme isEqualToString:@"http"] && ![scheme isEqualToString:@"https"]) {
        return;
    }
    NSString *urlStr = url.absoluteString ?: @"";
    if (urlStr.length == 0 || [_lastFaviconHintUrl isEqualToString:urlStr]) {
        return;
    }
    _lastFaviconHintUrl = [urlStr copy];

    static NSString * const kDiscoverFaviconsJs =
        @"(() => {"
        @"  const links = Array.from(document.querySelectorAll('link[rel]'));"
        @"  const candidates = [];"
        @"  for (const el of links) {"
        @"    const rel = String(el.getAttribute('rel') || '').toLowerCase().split(/\\s+/);"
        @"    if (rel.includes('mask-icon')) continue;"
        @"    const isIcon = rel.includes('icon');"
        @"    const isTouch = rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed');"
        @"    if (!isIcon && !isTouch) continue;"
        @"    const href = el.href;"
        @"    if (!href) continue;"
        @"    const type = String(el.getAttribute('type') || '').toLowerCase();"
        @"    const sizes = String(el.getAttribute('sizes') || '').toLowerCase();"
        @"    let sizeScore = 0;"
        @"    const m = sizes.match(/(\\d+)\\s*x\\s*(\\d+)/);"
        @"    if (m) sizeScore = Math.max(parseInt(m[1], 10) || 0, parseInt(m[2], 10) || 0);"
        @"    const lower = href.toLowerCase();"
        @"    const isSvg = type.includes('svg') || lower.startsWith('data:image/svg+xml') || /\\.svg([?#]|$)/.test(lower);"
        @"    candidates.push({ href, isTouch: !isIcon && isTouch, isSvg, sizeScore });"
        @"  }"
        @"  const rank = (s) => (s >= 32 && s <= 64 ? 4 : s > 64 && s <= 128 ? 3 : s >= 16 && s < 32 ? 2 : s > 128 ? 1 : 0);"
        @"  candidates.sort((a, b) => {"
        @"    if (a.isTouch !== b.isTouch) return a.isTouch ? 1 : -1;"
        @"    if (a.isSvg !== b.isSvg) return a.isSvg ? 1 : -1;"
        @"    return rank(b.sizeScore) - rank(a.sizeScore) || b.sizeScore - a.sizeScore;"
        @"  });"
        @"  const seen = new Set();"
        @"  const out = [];"
        @"  for (const c of candidates) {"
        @"    if (seen.has(c.href)) continue;"
        @"    seen.add(c.href);"
        @"    out.push(c.href);"
        @"    if (out.length >= 6) break;"
        @"  }"
        @"  return { url: String(location.href || ''), candidates: out };"
        @"})()";

    NSString *tabIdCopy = [_tabId copy];
    NSString *fallbackUrl = [urlStr copy];
    [wv evaluateJavaScript:kDiscoverFaviconsJs completionHandler:^(id _Nullable result, NSError * _Nullable error) {
        @autoreleasepool {
            if (error != nil || ![result isKindOfClass:[NSDictionary class]]) {
                keyline_emit_browser_event(@{
                    @"type": @"favicon_hint",
                    @"tabId": tabIdCopy ?: @"",
                    @"url": fallbackUrl,
                    @"candidates": @[],
                });
                return;
            }
            NSDictionary *dict = (NSDictionary *)result;
            NSString *resolvedUrl = [dict[@"url"] isKindOfClass:[NSString class]] && ((NSString *)dict[@"url"]).length > 0
                ? dict[@"url"]
                : fallbackUrl;
            NSArray *cands = [dict[@"candidates"] isKindOfClass:[NSArray class]] ? dict[@"candidates"] : @[];
            keyline_emit_browser_event(@{
                @"type": @"favicon_hint",
                @"tabId": tabIdCopy ?: @"",
                @"url": resolvedUrl,
                @"candidates": cands,
            });
        }
    }];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    [self emitMeta];
    [self captureFaviconHints];
}

- (void)webView:(WKWebView *)webView didCommitNavigation:(WKNavigation *)navigation {
    _documentLost = NO;
    [self emitMeta];
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self emitMeta];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self emitMeta];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    _documentGeneration++;
    _documentLost = YES;
    [self emitMeta];
    if (![_host isTabVisibleInViewport:_tabId]) {
        [self detachFromBackstage];
        return;
    }
    [self recoverDocumentIfNeeded];
}

- (nullable WKWebView *)webView:(WKWebView *)webView
 createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
            forNavigationAction:(WKNavigationAction *)navigationAction
                 windowFeatures:(WKWindowFeatures *)windowFeatures {
    NSURL *targetURL = navigationAction.request.URL;
    NSString *urlStr = targetURL.absoluteString ?: @"";
    BOOL isBlank = (targetURL == nil || urlStr.length == 0 || [urlStr isEqualToString:@"about:blank"]);
    if (!isBlank && !keyline_is_safe_navigation_url(targetURL, YES)) {
        return nil;
    }
    if (_host == nil || configuration == nil) {
        return nil;
    }
    return [_host createPopupTabWithConfiguration:configuration
                                      parentTabId:_tabId ?: @""
                                       initialUrl:isBlank ? @"about:blank" : urlStr];
}

- (void)webViewDidClose:(WKWebView *)webView {
    NSString *tabId = _tabId;
    NSString *parentTabId = _parentTabId;
    KeylineBrowserHost *host = _host;
    if (tabId.length == 0 || host == nil) {
        return;
    }
    if (host.tabs[tabId] != webView) {
        return;
    }
    [host closeTab:tabId];
    keyline_emit_browser_event(@{
        @"type": @"tab_closed",
        @"tabId": tabId,
        @"parentTabId": parentTabId ?: @"",
    });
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
    alert.messageText = webView.URL.host ?: KL_TR(@"网页提示", @"Webpage Alert");
    alert.informativeText = message ?: @"";
    [alert addButtonWithTitle:KL_TR(@"好", @"OK")];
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
    alert.messageText = webView.URL.host ?: KL_TR(@"网页确认", @"Webpage Confirmation");
    alert.informativeText = message ?: @"";
    [alert addButtonWithTitle:KL_TR(@"确定", @"OK")];
    [alert addButtonWithTitle:KL_TR(@"取消", @"Cancel")];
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
    alert.messageText = webView.URL.host ?: KL_TR(@"网页输入", @"Webpage Prompt");
    alert.informativeText = prompt ?: @"";
    [alert addButtonWithTitle:KL_TR(@"确定", @"OK")];
    [alert addButtonWithTitle:KL_TR(@"取消", @"Cancel")];
    NSTextField *input = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 260, 24)];
    input.stringValue = defaultText ?: @"";
    alert.accessoryView = input;
    [alert beginSheetModalForWindow:_host.hostWindow completionHandler:^(NSModalResponse resp) {
        completionHandler(resp == NSAlertFirstButtonReturn ? input.stringValue : nil);
    }];
}

- (void)webView:(WKWebView *)webView
runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
initiatedByFrame:(WKFrameInfo *)frame
completionHandler:(void (^)(NSArray<NSURL *> * _Nullable URLs))completionHandler {
    KeylineBrowserHost *host = _host;
    NSWindow *window = host.hostWindow;
    if (host == nil || ![host isTabVisibleInViewport:_tabId] || window == nil) {
        completionHandler(nil);
        return;
    }
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = !parameters.allowsDirectories;
    panel.canChooseDirectories = parameters.allowsDirectories;
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    panel.resolvesAliases = YES;
    [panel beginSheetModalForWindow:window completionHandler:^(NSModalResponse resp) {
        if (resp == NSModalResponseOK && panel.URLs.count > 0) {
            completionHandler(panel.URLs);
        } else {
            completionHandler(nil);
        }
    }];
}

@end

// Cached on the main thread. The global event tap must not wait for AppKit,
// run JavaScript, or walk the accessibility tree while deciding a right press.
static os_unfair_lock gBrowserRectLock = OS_UNFAIR_LOCK_INIT;
static CGRect gBrowserRect;
static NSInteger gBrowserWindowNumber;
static BOOL gBrowserKey;

bool keyline_browser_press_hit(CGEventRef event) {
    CGPoint point = CGEventGetLocation(event);
    int64_t window = CGEventGetIntegerValueField(event, kCGMouseEventWindowUnderMousePointer);
    os_unfair_lock_lock(&gBrowserRectLock);
    bool hit = (window > 0 ? window == gBrowserWindowNumber : gBrowserKey)
        && CGRectContainsPoint(gBrowserRect, point);
    os_unfair_lock_unlock(&gBrowserRectLock);
    return hit;
}

static void (*gOrigWKAddTrackingArea)(id, SEL, NSTrackingArea *) = NULL;
static void (*gOrigWKRemoveTrackingArea)(id, SEL, NSTrackingArea *) = NULL;

static void keyline_wk_addTrackingArea(id self, SEL _cmd, NSTrackingArea *area) {
    KeylineBrowserHost *host = [KeylineBrowserHost shared];
    NSTrackingArea *effective = (self == host.hostWebView && area != nil)
        ? [host wrapHostTrackingAreaIfNeeded:area]
        : area;
    gOrigWKAddTrackingArea(self, _cmd, effective);
}

static void keyline_wk_removeTrackingArea(id self, SEL _cmd, NSTrackingArea *area) {
    KeylineBrowserHost *host = [KeylineBrowserHost shared];
    NSTrackingArea *effective = (self == host.hostWebView && area != nil)
        ? [host unwrapHostTrackingAreaIfNeeded:area]
        : area;
    gOrigWKRemoveTrackingArea(self, _cmd, effective);
}

static void keyline_install_host_tracking_swizzle(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        Class cls = [WKWebView class];
        SEL addSel = @selector(addTrackingArea:);
        Method addMethod = class_getInstanceMethod(cls, addSel);
        if (addMethod != NULL) {
            gOrigWKAddTrackingArea = (void (*)(id, SEL, NSTrackingArea *))method_getImplementation(addMethod);
            if (!class_addMethod(cls, addSel, (IMP)keyline_wk_addTrackingArea, method_getTypeEncoding(addMethod))) {
                method_setImplementation(addMethod, (IMP)keyline_wk_addTrackingArea);
            }
        }
        SEL remSel = @selector(removeTrackingArea:);
        Method remMethod = class_getInstanceMethod(cls, remSel);
        if (remMethod != NULL) {
            gOrigWKRemoveTrackingArea = (void (*)(id, SEL, NSTrackingArea *))method_getImplementation(remMethod);
            if (!class_addMethod(cls, remSel, (IMP)keyline_wk_removeTrackingArea, method_getTypeEncoding(remMethod))) {
                method_setImplementation(remMethod, (IMP)keyline_wk_removeTrackingArea);
            }
        }
    });
}

@implementation KeylineHostTrackingProxy

- (instancetype)initWithHost:(KeylineBrowserHost *)host targetOwner:(id)targetOwner {
    self = [super init];
    if (self != nil) {
        _host = host;
        _targetOwner = targetOwner;
        _pointerOccluded = NO;
    }
    return self;
}

- (NSEvent * _Nullable)syntheticEnterExit:(NSEventType)type fromEvent:(NSEvent *)event location:(NSPoint)location {
    NSWindow *win = event.window ?: _host.hostWindow;
    if (win == nil) {
        return nil;
    }
    return [NSEvent enterExitEventWithType:type
                                  location:location
                             modifierFlags:event.modifierFlags
                                 timestamp:event.timestamp
                              windowNumber:win.windowNumber
                                   context:nil
                               eventNumber:event.eventNumber
                            trackingNumber:0
                                  userData:NULL];
}

- (void)mouseEntered:(NSEvent *)event {
    id owner = _targetOwner;
    if (owner == nil) {
        return;
    }
    if ([_host isWindowPointOccludedByActiveTab:event.locationInWindow]) {
        _pointerOccluded = YES;
        return;
    }
    _pointerOccluded = NO;
    if ([owner respondsToSelector:@selector(mouseEntered:)]) {
        [owner mouseEntered:event];
    }
}

- (void)mouseExited:(NSEvent *)event {
    id owner = _targetOwner;
    BOOL wasOccluded = _pointerOccluded;
    _pointerOccluded = NO;
    if (wasOccluded || owner == nil) {
        return;
    }
    if ([owner respondsToSelector:@selector(mouseExited:)]) {
        [owner mouseExited:event];
    }
}

- (void)mouseMoved:(NSEvent *)event {
    id owner = _targetOwner;
    if (owner == nil) {
        return;
    }
    if ([_host isWindowPointOccludedByActiveTab:event.locationInWindow]) {
        if (!_pointerOccluded) {
            _pointerOccluded = YES;
            if ([owner respondsToSelector:@selector(mouseExited:)]) {
                NSEvent *exitEvent = [self syntheticEnterExit:NSEventTypeMouseExited
                                                    fromEvent:event
                                                     location:NSMakePoint(-1.0, -1.0)];
                if (exitEvent != nil) {
                    [owner mouseExited:exitEvent];
                }
            }
        }
        return;
    }
    if (_pointerOccluded) {
        _pointerOccluded = NO;
        if ([owner respondsToSelector:@selector(mouseEntered:)]) {
            NSEvent *enterEvent = [self syntheticEnterExit:NSEventTypeMouseEntered
                                                 fromEvent:event
                                                  location:event.locationInWindow];
            if (enterEvent != nil) {
                [owner mouseEntered:enterEvent];
            }
        }
    }
    if ([owner respondsToSelector:@selector(mouseMoved:)]) {
        [owner mouseMoved:event];
    }
}

- (void)cursorUpdate:(NSEvent *)event {
    id owner = _targetOwner;
    if (owner == nil) {
        return;
    }
    if ([_host isWindowPointOccludedByActiveTab:event.locationInWindow]) {
        return;
    }
    if ([owner respondsToSelector:@selector(cursorUpdate:)]) {
        [owner cursorUpdate:event];
    }
}

@end

@implementation KeylineBrowserHost

- (void)updateGestureBounds:(NSNotification * __unused)note {
    NSWindow *window = _hostWindow;
    WKWebView *web = _activeTabId ? _tabs[_activeTabId] : nil;
    NSRect rect = NSZeroRect;
    if (web && _viewportVisible && web.window == window && web.superview != _backstageView &&
        !web.isHiddenOrHasHiddenAncestor && window.isVisible && !window.isMiniaturized) {
        rect = [window convertRectToScreen:[web convertRect:web.bounds toView:nil]];
        rect.origin.y = NSMaxY(NSScreen.screens.firstObject.frame) - NSMaxY(rect);
    }
    NSInteger number = window.windowNumber;
    BOOL key = window.isKeyWindow;
    os_unfair_lock_lock(&gBrowserRectLock);
    gBrowserRect = rect;
    gBrowserWindowNumber = number;
    gBrowserKey = key;
    os_unfair_lock_unlock(&gBrowserRectLock);
}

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
        _observingHostFrame = NO;
        _hostTrackingWrappers = [NSMapTable strongToStrongObjectsMapTable];
        _hostTrackingProxies = [NSMapTable strongToStrongObjectsMapTable];
    }
    return self;
}

- (BOOL)isWindowPointOccludedByActiveTab:(NSPoint)windowPoint {
    if (!_viewportVisible || _activeTabId == nil || _hostWindow == nil) {
        return NO;
    }
    WKWebView *activeWv = _tabs[_activeTabId];
    if (activeWv == nil || activeWv.hidden || activeWv.superview == _backstageView || activeWv.window != _hostWindow) {
        return NO;
    }
    NSPoint localPt = [activeWv convertPoint:windowPoint fromView:nil];
    if (!NSPointInRect(localPt, activeWv.bounds)) {
        return NO;
    }
    NSView *contentView = _hostWindow.contentView;
    if (contentView == nil) {
        return NO;
    }
    NSPoint hitPt = contentView.superview != nil
        ? [contentView.superview convertPoint:windowPoint fromView:nil]
        : windowPoint;
    NSView *hit = [contentView hitTest:hitPt];
    return hit == activeWv || (hit != nil && [hit isDescendantOf:activeWv]);
}

- (NSTrackingArea *)wrapHostTrackingAreaIfNeeded:(NSTrackingArea *)area {
    if (area == nil || (area.options & NSTrackingMouseMoved) == 0) {
        return area;
    }
    id owner = area.owner;
    if (owner == nil || [owner isKindOfClass:[KeylineHostTrackingProxy class]]) {
        return area;
    }
    NSTrackingArea *existing = [_hostTrackingWrappers objectForKey:area];
    if (existing != nil) {
        return existing;
    }
    KeylineHostTrackingProxy *proxy = [[KeylineHostTrackingProxy alloc] initWithHost:self targetOwner:owner];
    NSTrackingArea *wrapped = [[NSTrackingArea alloc] initWithRect:area.rect
                                                           options:area.options
                                                             owner:proxy
                                                          userInfo:area.userInfo];
    [_hostTrackingWrappers setObject:wrapped forKey:area];
    [_hostTrackingProxies setObject:proxy forKey:area];
    return wrapped;
}

- (NSTrackingArea *)unwrapHostTrackingAreaIfNeeded:(NSTrackingArea *)area {
    if (area == nil) {
        return area;
    }
    NSTrackingArea *wrapped = [_hostTrackingWrappers objectForKey:area];
    if (wrapped == nil) {
        return area;
    }
    [_hostTrackingWrappers removeObjectForKey:area];
    [_hostTrackingProxies removeObjectForKey:area];
    return wrapped;
}

- (void)unwrapAllHostTrackingAreasForView:(NSView * _Nullable)view {
    if (view == nil || _hostTrackingWrappers.count == 0) {
        [_hostTrackingWrappers removeAllObjects];
        [_hostTrackingProxies removeAllObjects];
        return;
    }
    NSArray<NSTrackingArea *> *originals = [_hostTrackingWrappers.keyEnumerator.allObjects copy];
    for (NSTrackingArea *orig in originals) {
        NSTrackingArea *wrapped = [_hostTrackingWrappers objectForKey:orig];
        [_hostTrackingWrappers removeObjectForKey:orig];
        [_hostTrackingProxies removeObjectForKey:orig];
        if (wrapped != nil) {
            if ([view isKindOfClass:[WKWebView class]] && gOrigWKRemoveTrackingArea != NULL && gOrigWKAddTrackingArea != NULL) {
                gOrigWKRemoveTrackingArea(view, @selector(removeTrackingArea:), wrapped);
                gOrigWKAddTrackingArea(view, @selector(addTrackingArea:), orig);
            } else {
                [view removeTrackingArea:wrapped];
                [view addTrackingArea:orig];
            }
        }
    }
}

- (void)wrapExistingHostTrackingAreas:(NSView *)hostWv {
    if (hostWv == nil) {
        return;
    }
    NSArray<NSTrackingArea *> *existing = [hostWv.trackingAreas copy];
    for (NSTrackingArea *area in existing) {
        if ((area.options & NSTrackingMouseMoved) == 0) {
            continue;
        }
        id owner = area.owner;
        if (owner == nil || [owner isKindOfClass:[KeylineHostTrackingProxy class]]) {
            continue;
        }
        NSTrackingArea *wrapped = [self wrapHostTrackingAreaIfNeeded:area];
        if (wrapped != area) {
            if ([hostWv isKindOfClass:[WKWebView class]] && gOrigWKRemoveTrackingArea != NULL && gOrigWKAddTrackingArea != NULL) {
                gOrigWKRemoveTrackingArea(hostWv, @selector(removeTrackingArea:), area);
                gOrigWKAddTrackingArea(hostWv, @selector(addTrackingArea:), wrapped);
            } else {
                [hostWv removeTrackingArea:area];
                [hostWv addTrackingArea:wrapped];
            }
        }
    }
}

- (void)ensureLocalEventMonitor {
    if (_localEventMonitor != nil) {
        return;
    }
    __weak KeylineBrowserHost *weakSelf = self;
    NSEventMask mask = NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown | NSEventMaskKeyDown
        | NSEventMaskOtherMouseDown | NSEventMaskScrollWheel | NSEventMaskMagnify;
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
        KeylineTabDelegate *delegate = strongSelf.delegates[strongSelf.activeTabId];
        BOOL targetsWebView = NO;
        if (event.type != NSEventTypeKeyDown) {
            NSPoint ptInWv = [activeWv convertPoint:event.locationInWindow fromView:nil];
            targetsWebView = NSPointInRect(ptInWv, activeWv.bounds);
            // These gestures keep a conversation tab without changing how agent
            // pages pause. Ignore inertial scrolling from a previous gesture.
            if (event.type == NSEventTypeScrollWheel || event.type == NSEventTypeMagnify
                || event.type == NSEventTypeOtherMouseDown) {
                if (targetsWebView && (event.type != NSEventTypeScrollWheel ||
                    (event.momentumPhase == NSEventPhaseNone &&
                    (event.scrollingDeltaX != 0 || event.scrollingDeltaY != 0)))) {
                    [delegate keepAfterGesture];
                }
                return event;
            }
        } else {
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
                        || [chars isEqualToString:@"4"]) {
                        if ([chars isEqualToString:@"r"]) {
                            [delegate keepAfterGesture];
                            [activeWv reload];
                            return nil;
                        }
                        if ([chars isEqualToString:@"["]) {
                            if (activeWv.canGoBack) { [delegate keepAfterGesture]; [activeWv goBack]; }
                            return nil;
                        }
                        if ([chars isEqualToString:@"]"]) {
                            if (activeWv.canGoForward) { [delegate keepAfterGesture]; [activeWv goForward]; }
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
        if (targetsWebView) [delegate noteUserInteraction];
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
    keyline_install_host_tracking_swizzle();
    NSView *prevHost = _hostWebView;
    if (prevHost != hostWv) {
        [self unwrapAllHostTrackingAreasForView:prevHost];
        if (_observingHostFrame && prevHost != nil) {
            [[NSNotificationCenter defaultCenter] removeObserver:self
                                                            name:NSViewFrameDidChangeNotification
                                                          object:prevHost];
            _observingHostFrame = NO;
        }
        if (_hostWindow) [[NSNotificationCenter defaultCenter] removeObserver:self name:nil object:_hostWindow];
        _hostWebView = hostWv;
        _hostWindow = hostWv.window;
        if (_hostWindow) {
            for (NSString *name in @[NSWindowDidMoveNotification, NSWindowDidBecomeKeyNotification,
                    NSWindowDidResignKeyNotification, NSWindowDidChangeScreenNotification,
                    NSWindowDidMiniaturizeNotification, NSWindowDidDeminiaturizeNotification]) {
                [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(updateGestureBounds:)
                    name:name object:_hostWindow];
            }
        }
        [hostWv setPostsFrameChangedNotifications:YES];
        [[NSNotificationCenter defaultCenter] addObserver:self
                                                 selector:@selector(hostViewFrameDidChange:)
                                                     name:NSViewFrameDidChangeNotification
                                                   object:hostWv];
        _observingHostFrame = YES;
        [self wrapExistingHostTrackingAreas:hostWv];
    } else {
        if (_hostWindow == nil && hostWv.window != nil) {
            _hostWindow = hostWv.window;
        }
        [self wrapExistingHostTrackingAreas:hostWv];
    }

    [self ensureBackstageView];
    [self ensureLocalEventMonitor];
}

- (NSView *)ensureBackstageView {
    if (_backstageWindow == nil) {
        KeylineBackstageWindow *win = [[KeylineBackstageWindow alloc]
            initWithContentRect:NSMakeRect(-20000, -20000, 1280, 800)
                      styleMask:NSWindowStyleMaskBorderless
                        backing:NSBackingStoreBuffered
                          defer:NO];
        win.releasedWhenClosed = NO;
        win.ignoresMouseEvents = YES;
        win.excludedFromWindowsMenu = YES;
        win.hasShadow = NO;
        win.collectionBehavior =
            NSWindowCollectionBehaviorIgnoresCycle | NSWindowCollectionBehaviorTransient;
        _backstageWindow = win;
    }
    if (_backstageView == nil) {
        _backstageView = [[KeylineBackstageView alloc] initWithFrame:NSMakeRect(-20000, -20000, 1280, 800)];
        _backstageView.wantsLayer = YES;
        _backstageView.alphaValue = 1.0;
        _backstageView.hidden = NO;
        keyline_enable_clips_to_bounds(_backstageView);
    }
    NSView *content = _backstageWindow.contentView;
    if (content != nil) {
        keyline_enable_clips_to_bounds(content);
        if (_backstageView.superview != content) {
            [_backstageView removeFromSuperview];
            _backstageView.frame = NSMakeRect(-20000, -20000, 1280, 800);
            [content addSubview:_backstageView];
        }
    }
    return _backstageView;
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

static WKWebsiteDataStore *keyline_data_store_for_profile(NSString * _Nullable profileId) {
    NSString *trimmed = [profileId stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (trimmed.length == 0 || [trimmed isEqualToString:@"default"]) {
        return [WKWebsiteDataStore defaultDataStore];
    }
    if ([trimmed isEqualToString:@"ephemeral"] || [trimmed isEqualToString:@"incognito"]) {
        return [WKWebsiteDataStore nonPersistentDataStore];
    }
    if (@available(macOS 14.0, *)) {
        NSString *seeded = [@"keyline.browser.profile:" stringByAppendingString:trimmed];
        NSData *utf8 = [seeded dataUsingEncoding:NSUTF8StringEncoding];
        unsigned char digest[CC_SHA256_DIGEST_LENGTH];
        CC_SHA256(utf8.bytes, (CC_LONG)utf8.length, digest);
        uuid_t bytes;
        memcpy(bytes, digest, 16);
        bytes[6] = (bytes[6] & 0x0F) | 0x50;
        bytes[8] = (bytes[8] & 0x3F) | 0x80;
        NSUUID *identifier = [[NSUUID alloc] initWithUUIDBytes:bytes];
        return [WKWebsiteDataStore dataStoreForIdentifier:identifier];
    }
    return [WKWebsiteDataStore nonPersistentDataStore];
}

- (WKWebView * _Nullable)createTab:(NSString *)tabId urlString:(NSString *)urlString profileId:(NSString * _Nullable)profileId preview:(BOOL)preview {
    if (tabId.length == 0) {
        return nil;
    }
    WKWebView *existing = _tabs[tabId];
    if (existing != nil) {
        [self navigateTab:tabId action:@"url" urlString:urlString];
        return existing;
    }

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    if (@available(macOS 14.0, *)) {
        config.preferences.inactiveSchedulingPolicy = WKInactiveSchedulingPolicySuspend;
    }
    config.websiteDataStore = keyline_data_store_for_profile(profileId);
    config.defaultWebpagePreferences.allowsContentJavaScript = YES;
    config.preferences.javaScriptCanOpenWindowsAutomatically = YES;
    config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
    config.applicationNameForUserAgent = @"Version/18.0 Safari/605.1.15";

    NSView *backstage = [self ensureBackstageView];
    NSRect initialFrame = backstage != nil ? backstage.bounds : NSMakeRect(0, 0, 1280, 800);
    if (initialFrame.size.width < 100 || initialFrame.size.height < 100) {
        initialFrame = NSMakeRect(0, 0, 1280, 800);
    }

    KeylineBrowserWebView *wv = [[KeylineBrowserWebView alloc] initWithFrame:initialFrame configuration:config];
    wv.browserHost = self;
    keyline_enable_clips_to_bounds(wv);
    wv.allowsBackForwardNavigationGestures = YES;
    wv.allowsMagnification = YES;
    if ([wv respondsToSelector:@selector(setInspectable:)]) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
        [(id)wv setValue:@YES forKey:@"inspectable"];
#pragma clang diagnostic pop
    }

    KeylineTabDelegate *delegate = [[KeylineTabDelegate alloc] initWithTabId:tabId webView:wv host:self];
    delegate.profileId = profileId;
    WKUserContentController *controller = wv.configuration.userContentController;
    NSString *passkeyToken = [NSUUID UUID].UUIDString;
    delegate.passkeyToken = passkeyToken;
    [controller addScriptMessageHandler:delegate contentWorld:WKContentWorld.pageWorld name:@"keylinePasskey"];
    NSString *passkeySource = [kPasskeyObserverJsTemplate stringByReplacingOccurrencesOfString:@"__TOKEN__" withString:passkeyToken];
    [controller addUserScript:[[WKUserScript alloc] initWithSource:passkeySource
        injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:NO inContentWorld:WKContentWorld.pageWorld]];
    if (preview) {
        delegate.preview = YES;
        // Observe only trusted edits, in an isolated world. No form values,
        // element metadata or keystrokes leave the page.
        WKContentWorld *world = WKContentWorld.defaultClientWorld;
        [controller addScriptMessageHandler:delegate contentWorld:world name:@"keepPreview"];
        NSString *source =
            @"(() => { let sent = false;"
            @"const keep = e => { if (sent || !e.isTrusted) return;"
            @"sent = true; window.webkit.messageHandlers.keepPreview.postMessage(true); };"
            @"for (const type of ['beforeinput','input','change','compositionstart','drop'])"
            @"window.addEventListener(type, keep, true); })();";
        [controller addUserScript:[[WKUserScript alloc] initWithSource:source
            injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:NO inContentWorld:world]];
    }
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

- (WKWebView * _Nullable)createPopupTabWithConfiguration:(WKWebViewConfiguration *)configuration
                                             parentTabId:(NSString *)parentTabId
                                              initialUrl:(NSString *)urlString {
    if (configuration == nil) {
        return nil;
    }
    NSString *tabId = nil;
    for (int attempt = 0; attempt < 8; attempt++) {
        NSString *candidate = [NSString stringWithFormat:@"tab_%@",
            [[NSUUID UUID].UUIDString.lowercaseString substringToIndex:8]];
        if (_tabs[candidate] == nil) {
            tabId = candidate;
            break;
        }
    }
    if (tabId == nil) {
        return nil;
    }

    // Preserve WebKit's passed-in configuration (relatedWebView / websiteDataStore / processPool)
    // so window.opener and OAuth popup session state stay intact, while giving the popup its own
    // WKUserContentController to avoid duplicate scriptMessageHandler registration crashes.
    configuration.userContentController = [[WKUserContentController alloc] init];
    if (@available(macOS 14.0, *)) {
        configuration.preferences.inactiveSchedulingPolicy = WKInactiveSchedulingPolicySuspend;
    }
    configuration.defaultWebpagePreferences.allowsContentJavaScript = YES;
    configuration.preferences.javaScriptCanOpenWindowsAutomatically = YES;
    configuration.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
    configuration.applicationNameForUserAgent = @"Version/18.0 Safari/605.1.15";

    NSRect initialFrame = _backstageView != nil ? _backstageView.bounds : NSMakeRect(0, 0, 1280, 800);
    if (initialFrame.size.width < 100 || initialFrame.size.height < 100) {
        initialFrame = NSMakeRect(0, 0, 1280, 800);
    }

    WKWebView *wv = [[WKWebView alloc] initWithFrame:initialFrame configuration:configuration];
    keyline_enable_clips_to_bounds(wv);
    wv.allowsBackForwardNavigationGestures = YES;
    wv.allowsMagnification = YES;
    if ([wv respondsToSelector:@selector(setInspectable:)]) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
        [(id)wv setValue:@YES forKey:@"inspectable"];
#pragma clang diagnostic pop
    }

    KeylineTabDelegate *parentDelegate = parentTabId.length > 0 ? _delegates[parentTabId] : nil;
    KeylineTabDelegate *delegate = [[KeylineTabDelegate alloc] initWithTabId:tabId webView:wv host:self];
    delegate.profileId = parentDelegate.profileId;
    delegate.parentTabId = parentTabId.length > 0 ? parentTabId : nil;

    WKUserContentController *controller = wv.configuration.userContentController;
    NSString *passkeyToken = [NSUUID UUID].UUIDString;
    delegate.passkeyToken = passkeyToken;
    [controller addScriptMessageHandler:delegate contentWorld:WKContentWorld.pageWorld name:@"keylinePasskey"];
    NSString *passkeySource = [kPasskeyObserverJsTemplate stringByReplacingOccurrencesOfString:@"__TOKEN__" withString:passkeyToken];
    [controller addUserScript:[[WKUserScript alloc] initWithSource:passkeySource
        injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:NO inContentWorld:WKContentWorld.pageWorld]];

    wv.navigationDelegate = delegate;
    wv.UIDelegate = delegate;
    [delegate startObserving];

    _tabs[tabId] = wv;
    _delegates[tabId] = delegate;

    if (_backstageView != nil) {
        [_backstageView addSubview:wv];
    }

    [self layoutTabs];
    keyline_emit_browser_event(@{
        @"type": @"new_tab",
        @"tabId": tabId,
        @"nativeCreated": @YES,
        @"parentTabId": parentTabId ?: @"",
        @"url": urlString.length > 0 ? urlString : @"about:blank",
    });
    return wv;
}

- (BOOL)navigateTab:(NSString *)tabId action:(NSString *)action urlString:(NSString * _Nullable)urlString {
    WKWebView *wv = _tabs[tabId];
    if (wv == nil) {
        return NO;
    }
    [_delegates[tabId] prepareForAccess];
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
        WKUserContentController *controller = wv.configuration.userContentController;
        [controller removeScriptMessageHandlerForName:@"keylinePasskey" contentWorld:WKContentWorld.pageWorld];
        [controller removeScriptMessageHandlerForName:@"keepPreview" contentWorld:WKContentWorld.defaultClientWorld];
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
    [self ensureBackstageView];
    // Keep the offscreen viewport at 1280 × 800 in its own non-key window so
    // background tabs never steal firstResponder/IME focus from the workspace
    // and resizing the workspace never wakes or resizes background documents.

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
        KeylineTabDelegate *delegate = _delegates[tid];
        if (isActiveVisible) {
            [delegate cancelIdleTimer];
            delegate.detached = NO;
            BOOL reparented = NO;
            if (wv.superview != superview) {
                [wv removeFromSuperview];
                if (!NSEqualRects(wv.frame, targetFrame)) {
                    wv.frame = targetFrame;
                }
                [superview addSubview:wv positioned:NSWindowAbove relativeTo:hostWv];
                [delegate recoverDocumentIfNeeded];
                reparented = YES;
            } else {
                NSArray<NSView *> *subs = superview.subviews;
                NSUInteger hostIdx = [subs indexOfObject:hostWv];
                NSUInteger wvIdx = [subs indexOfObject:wv];
                if (hostIdx != NSNotFound && wvIdx != NSNotFound && wvIdx < hostIdx) {
                    [wv removeFromSuperview];
                    [superview addSubview:wv positioned:NSWindowAbove relativeTo:hostWv];
                    reparented = YES;
                }
                if (!NSEqualRects(wv.frame, targetFrame)) {
                    wv.frame = targetFrame;
                }
            }
            keyline_enable_clips_to_bounds(wv);
            wv.hidden = NO;
            wv.alphaValue = 1.0;
            if (reparented) {
                [wv setNeedsLayout:YES];
                [wv setNeedsDisplay:YES];
            }
        } else {
            if (delegate.detached) continue;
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
            if (!delegate.idleTimer) [delegate scheduleIdleTimer];
            NSRect bgFrame = _backstageView.bounds;
            if (!NSEqualRects(wv.frame, bgFrame)) {
                wv.frame = bgFrame;
            }
            wv.hidden = NO;
            wv.alphaValue = 1.0;
        }
    }
    [self updateGestureBounds:nil];
}

@end

@implementation KeylineBrowserWebView
- (BOOL)acceptsFirstResponder {
    KeylineBrowserHost *host = _browserHost;
    if (host != nil && (self.superview == host.backstageView || self.window == host.backstageWindow)) {
        return NO;
    }
    return [super acceptsFirstResponder];
}
- (BOOL)becomeFirstResponder {
    KeylineBrowserHost *host = _browserHost;
    if (host != nil && (self.superview == host.backstageView || self.window == host.backstageWindow)) {
        return NO;
    }
    return [super becomeFirstResponder];
}
@end

// ===== C ABI entry points =====

// Quartz gives global points with a top-left origin, AppKit uses a bottom-left
// origin. Work in points throughout, including on mixed-scale displays.
bool keyline_browser_hit(double x, double y, char *tab, size_t len, double *u, double *v) {
    KeylineBrowserHost *host = KeylineBrowserHost.shared;
    NSWindow *window = host.hostWindow;
    NSString *tid = host.activeTabId;
    if (!window.isVisible || window.isMiniaturized || ![host isTabVisibleInViewport:tid]) return false;
    WKWebView *web = host.tabs[tid];
    NSScreen *primary = NSScreen.screens.firstObject;
    if (!primary || web.window != window || web.isHiddenOrHasHiddenAncestor) return false;
    NSPoint screen = NSMakePoint(x, NSMaxY(primary.frame) - y);
    if ([NSWindow windowNumberAtPoint:screen belowWindowWithWindowNumber:0] != window.windowNumber) return false;
    NSPoint point = [window convertPointFromScreen:screen];
    NSView *hit = [window.contentView hitTest:point];
    if (hit != web && ![hit isDescendantOf:web]) return false;
    NSPoint local = [web convertPoint:point fromView:nil];
    NSRect bounds = web.bounds;
    if (!NSPointInRect(local, bounds) || ![tid getCString:tab maxLength:len encoding:NSUTF8StringEncoding]) return false;
    *u = (local.x - NSMinX(bounds)) / NSWidth(bounds);
    *v = (local.y - NSMinY(bounds)) / NSHeight(bounds);
    if (!web.isFlipped) *v = 1.0 - *v;
    return true;
}

NSView * _Nullable keyline_browser_backstage_view(void) {
    return [[KeylineBrowserHost shared] ensureBackstageView];
}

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

void keyline_browser_create_tab(
    void *host_wkwebview,
    const char *tab_id_utf8,
    const char *url_utf8,
    const char *profile_id_utf8,
    int preview
) {
    if (tab_id_utf8 == NULL) {
        return;
    }
    NSString *tabId = [NSString stringWithUTF8String:tab_id_utf8];
    NSString *urlStr = url_utf8 != NULL ? [NSString stringWithUTF8String:url_utf8] : @"";
    NSString *profileId = profile_id_utf8 != NULL ? [NSString stringWithUTF8String:profile_id_utf8] : nil;
    NSView *hostView = host_wkwebview != NULL ? (__bridge NSView *)host_wkwebview : nil;
    if (tabId == nil) {
        return;
    }
    void (^work)(void) = ^{
        KeylineBrowserHost *host = [KeylineBrowserHost shared];
        if (hostView != nil) {
            [host attachHostWebView:hostView];
        }
        [host createTab:tabId urlString:urlStr ?: @"" profileId:profileId preview:(preview != 0)];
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

void keyline_browser_list_tabs(void *ctx, KeylineWkEvalCallback callback) {
    dispatch_async(dispatch_get_main_queue(), ^{
        KeylineBrowserHost *host = [KeylineBrowserHost shared];
        NSMutableArray *tabs = [NSMutableArray arrayWithCapacity:host.tabs.count];
        for (NSString *tabId in [host.tabs.allKeys sortedArrayUsingSelector:@selector(compare:)]) {
            WKWebView *wv = host.tabs[tabId];
            KeylineTabDelegate *delegate = host.delegates[tabId];
            NSMutableDictionary *tab = [@{
                @"tabId": tabId,
                @"url": wv.URL.absoluteString ?: @"",
                @"title": wv.title ?: @"",
                @"isLoading": @(wv.isLoading),
                @"progress": @(wv.estimatedProgress),
                @"canGoBack": @(wv.canGoBack),
                @"canGoForward": @(wv.canGoForward),
            } mutableCopy];
            if (delegate.profileId.length > 0) {
                tab[@"profileId"] = delegate.profileId;
            }
            [tabs addObject:tab];
        }
        NSError *error = nil;
        NSData *data = [NSJSONSerialization dataWithJSONObject:tabs options:0 error:&error];
        NSString *json = data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : nil;
        callback(ctx, json.UTF8String, error.localizedDescription.UTF8String);
    });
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
        if (![[KeylineBrowserHost shared].delegates[tabId] prepareForDocumentAccess]) {
            cb(ctx, NULL, KL_TR(@"网页进程已终止，恢复后请重新调用 browser_snapshot。", @"Page process terminated. Use browser_snapshot after recovery.").UTF8String);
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
        if (![[KeylineBrowserHost shared].delegates[tabId] prepareForDocumentAccess]) {
            cb(ctx, NULL, 0, KL_TR(@"网页进程已终止，恢复后请重新调用 browser_snapshot。", @"Page process terminated. Use browser_snapshot after recovery.").UTF8String);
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

void keyline_browser_snapshot_poster(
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

    void (^runPoster)(void) = ^{
        KeylineBrowserHost *host = [KeylineBrowserHost shared];
        WKWebView *wv = host.tabs[tabId];
        KeylineTabDelegate *delegate = host.delegates[tabId];
        if (wv == nil || delegate == nil || delegate.detached || delegate.documentLost
            || wv.window == nil || wv.superview == host.backstageView || wv.hidden
            || wv.bounds.size.width < 4.0 || wv.bounds.size.height < 4.0) {
            cb(ctx, NULL, 0, "Target browser tab is not visible in viewport");
            return;
        }
        WKSnapshotConfiguration *config = [[WKSnapshotConfiguration alloc] init];
        config.snapshotWidth = @(MAX(1.0, round(wv.bounds.size.width)));
        [wv takeSnapshotWithConfiguration:config completionHandler:^(NSImage * _Nullable image, NSError * _Nullable error) {
            @autoreleasepool {
                if (error != nil || image == nil) {
                    NSString *errText = error.localizedDescription ?: @"Failed to capture WKWebView poster";
                    cb(ctx, NULL, 0, errText.UTF8String);
                    return;
                }
                NSData *jpegData = nil;
                NSDictionary *props = @{ NSImageCompressionFactor: @(0.85) };
                CGImageRef cgImage = [image CGImageForProposedRect:NULL context:nil hints:nil];
                if (cgImage != NULL) {
                    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:cgImage];
                    jpegData = [rep representationUsingType:NSBitmapImageFileTypeJPEG properties:props];
                }
                if (jpegData == nil) {
                    NSData *tiff = [image TIFFRepresentation];
                    if (tiff != nil) {
                        NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:tiff];
                        jpegData = [rep representationUsingType:NSBitmapImageFileTypeJPEG properties:props];
                    }
                }
                if (jpegData != nil && jpegData.length > 0) {
                    cb(ctx, (const unsigned char *)jpegData.bytes, (size_t)jpegData.length, NULL);
                } else {
                    cb(ctx, NULL, 0, "Failed to encode WKWebView poster as JPEG");
                }
            }
        }];
    };

    if ([NSThread isMainThread]) {
        runPoster();
    } else {
        dispatch_async(dispatch_get_main_queue(), runPoster);
    }
}

typedef void (*KeylineBookmarkMenuCallback)(
    void *ctx,
    const char *result_json_utf8
);

@interface KeylineBookmarkMenuHandler : NSObject
@property (nonatomic, copy, nullable) NSString *selectedUrl;
@property (nonatomic, assign) BOOL openInNewTab;
- (void)onBookmarkItemClicked:(NSMenuItem *)sender;
@end

@implementation KeylineBookmarkMenuHandler
- (void)onBookmarkItemClicked:(NSMenuItem *)sender {
    id obj = sender.representedObject;
    if ([obj isKindOfClass:[NSString class]]) {
        NSString *url = (NSString *)obj;
        if (url.length > 0) {
            _selectedUrl = [url copy];
            NSEventModifierFlags flags = NSApp.currentEvent.modifierFlags;
            _openInNewTab = ((flags & NSEventModifierFlagCommand) != 0);
        }
    }
}
@end

static NSString *keyline_truncate_menu_title(NSString *raw, NSUInteger maxChars) {
    NSString *trimmed = [raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (trimmed.length == 0) {
        return KL_TR(@"未命名", @"Untitled");
    }
    if (trimmed.length <= maxChars) {
        return trimmed;
    }
    NSRange range = [trimmed rangeOfComposedCharacterSequencesForRange:NSMakeRange(0, maxChars - 1)];
    return [[trimmed substringWithRange:range] stringByAppendingString:@"…"];
}

static NSImage * _Nullable keyline_menu_symbol_image(NSString *symbolName, CGFloat pointSize) {
    if (@available(macOS 11.0, *)) {
        NSImage *img = [NSImage imageWithSystemSymbolName:symbolName accessibilityDescription:nil];
        if (img != nil) {
            NSImageSymbolConfiguration *cfg = [NSImageSymbolConfiguration configurationWithPointSize:pointSize
                                                                                              weight:NSFontWeightRegular];
            NSImage *configured = [img imageWithSymbolConfiguration:cfg] ?: img;
            NSImage *canvas = [NSImage imageWithSize:NSMakeSize(16.0, 16.0)
                                             flipped:NO
                                      drawingHandler:^BOOL(NSRect dstRect) {
                NSSize s = configured.size;
                if (s.width <= 0.0 || s.height <= 0.0) {
                    return NO;
                }
                CGFloat scale = MIN(1.0, MIN(dstRect.size.width / s.width, dstRect.size.height / s.height));
                CGFloat w = s.width * scale;
                CGFloat h = s.height * scale;
                NSRect drawRect = NSMakeRect(
                    (dstRect.size.width - w) * 0.5,
                    (dstRect.size.height - h) * 0.5,
                    w,
                    h
                );
                [configured drawInRect:drawRect
                              fromRect:NSZeroRect
                             operation:NSCompositingOperationSourceOver
                              fraction:1.0];
                return YES;
            }];
            canvas.template = YES;
            return canvas;
        }
    }
    return nil;
}

static NSCache<NSString *, NSImage *> *keyline_menu_favicon_cache(void) {
    static NSCache<NSString *, NSImage *> *cache = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        cache = [[NSCache alloc] init];
        cache.countLimit = 512;
    });
    return cache;
}

static NSImage * _Nullable keyline_menu_favicon_image(NSString * _Nullable iconPath) {
    if (iconPath == nil || iconPath.length == 0) {
        return nil;
    }
    NSCache<NSString *, NSImage *> *cache = keyline_menu_favicon_cache();
    NSImage *cached = [cache objectForKey:iconPath];
    if (cached != nil) {
        return cached;
    }
    NSData *data = [NSData dataWithContentsOfFile:iconPath];
    if (data == nil || data.length == 0) {
        return nil;
    }
    NSImage *img = [[NSImage alloc] initWithData:data];
    if (img == nil || !img.isValid || img.representations.count == 0) {
        return nil;
    }
    NSSize targetPt = NSMakeSize(16.0, 16.0);
    for (NSImageRep *rep in img.representations) {
        rep.size = targetPt;
    }
    img.size = targetPt;
    img.template = NO;
    [cache setObject:img forKey:iconPath];
    return img;
}

static NSMenu *keyline_build_bookmark_menu(
    NSDictionary *folderNode,
    KeylineBookmarkMenuHandler *handler,
    NSInteger depth,
    NSImage * _Nullable folderIcon,
    NSImage * _Nullable bookmarkIcon
) {
    NSString *menuTitle = [folderNode[@"name"] isKindOfClass:[NSString class]] ? folderNode[@"name"] : @"";
    NSMenu *menu = [[NSMenu alloc] initWithTitle:menuTitle];
    menu.autoenablesItems = NO;

    NSArray *folders = [folderNode[@"folders"] isKindOfClass:[NSArray class]] ? folderNode[@"folders"] : @[];
    NSArray *bookmarks = [folderNode[@"bookmarks"] isKindOfClass:[NSArray class]] ? folderNode[@"bookmarks"] : @[];

    NSUInteger addedFolders = 0;
    if (depth < 16) {
        for (id obj in folders) {
            if (![obj isKindOfClass:[NSDictionary class]]) {
                continue;
            }
            NSDictionary *subDict = (NSDictionary *)obj;
            NSString *name = [subDict[@"name"] isKindOfClass:[NSString class]] ? subDict[@"name"] : KL_TR(@"文件夹", @"Folder");
            NSMenuItem *subItem = [[NSMenuItem alloc] initWithTitle:keyline_truncate_menu_title(name, 42)
                                                             action:nil
                                                      keyEquivalent:@""];
            subItem.enabled = YES;
            if (folderIcon != nil) {
                subItem.image = folderIcon;
            }
            subItem.submenu = keyline_build_bookmark_menu(subDict, handler, depth + 1, folderIcon, bookmarkIcon);
            [menu addItem:subItem];
            addedFolders += 1;
        }
    }

    NSUInteger addedBookmarks = 0;
    if (addedFolders > 0 && bookmarks.count > 0) {
        [menu addItem:[NSMenuItem separatorItem]];
    }

    for (id obj in bookmarks) {
        if (![obj isKindOfClass:[NSDictionary class]]) {
            continue;
        }
        NSDictionary *bm = (NSDictionary *)obj;
        NSString *urlStr = [bm[@"url"] isKindOfClass:[NSString class]] ? bm[@"url"] : @"";
        if (urlStr.length == 0) {
            continue;
        }
        NSString *title = [bm[@"title"] isKindOfClass:[NSString class]] && ((NSString *)bm[@"title"]).length > 0
            ? bm[@"title"]
            : urlStr;
        NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:keyline_truncate_menu_title(title, 48)
                                                      action:@selector(onBookmarkItemClicked:)
                                               keyEquivalent:@""];
        item.target = handler;
        item.representedObject = urlStr;
        item.enabled = YES;
        item.toolTip = [NSString stringWithFormat:@"%@\n%@", title, urlStr];
        NSString *iconPath = [bm[@"iconPath"] isKindOfClass:[NSString class]] ? bm[@"iconPath"] : nil;
        NSImage *resolvedIcon = keyline_menu_favicon_image(iconPath) ?: bookmarkIcon;
        if (resolvedIcon != nil) {
            item.image = resolvedIcon;
        }
        [menu addItem:item];
        addedBookmarks += 1;
    }

    if (addedFolders == 0 && addedBookmarks == 0) {
        NSMenuItem *emptyItem = [[NSMenuItem alloc] initWithTitle:KL_TR(@"空文件夹", @"Empty Folder") action:nil keyEquivalent:@""];
        emptyItem.enabled = NO;
        [menu addItem:emptyItem];
    }

    return menu;
}

void keyline_browser_popup_bookmark_menu(
    void *host_wkwebview,
    double x,
    double y,
    const char *folder_json_utf8,
    void *ctx,
    KeylineBookmarkMenuCallback cb
) {
    if (cb == NULL) {
        return;
    }
    if (host_wkwebview == NULL || folder_json_utf8 == NULL) {
        cb(ctx, NULL);
        return;
    }
    NSView *hostView = (__bridge NSView *)host_wkwebview;
    NSData *jsonData = [NSData dataWithBytes:folder_json_utf8 length:strlen(folder_json_utf8)];
    id parsed = [NSJSONSerialization JSONObjectWithData:jsonData options:0 error:nil];
    if (![parsed isKindOfClass:[NSDictionary class]]) {
        cb(ctx, NULL);
        return;
    }
    NSDictionary *folderDict = (NSDictionary *)parsed;

    // Always pop up asynchronously on the main queue so callers holding locks (like Tauri with_webview) return immediately.
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            if (hostView.window == nil) {
                cb(ctx, NULL);
                return;
            }
            KeylineBookmarkMenuHandler *handler = [[KeylineBookmarkMenuHandler alloc] init];
            NSImage *folderIcon = keyline_menu_symbol_image(@"folder", 13.0);
            NSImage *bookmarkIcon = keyline_menu_symbol_image(@"globe", 12.0);
            NSMenu *menu = keyline_build_bookmark_menu(folderDict, handler, 0, folderIcon, bookmarkIcon);

            NSPoint pt;
            if (hostView.isFlipped) {
                pt = NSMakePoint((CGFloat)x, (CGFloat)y);
            } else {
                pt = NSMakePoint((CGFloat)x, hostView.bounds.size.height - (CGFloat)y);
            }

            [menu popUpMenuPositioningItem:nil atLocation:pt inView:hostView];

            if (handler.selectedUrl.length > 0) {
                NSDictionary *result = @{
                    @"url": handler.selectedUrl,
                    @"openInNewTab": @(handler.openInNewTab),
                };
                NSData *outData = [NSJSONSerialization dataWithJSONObject:result options:0 error:nil];
                NSString *outStr = outData != nil
                    ? [[NSString alloc] initWithData:outData encoding:NSUTF8StringEncoding]
                    : nil;
                cb(ctx, outStr != nil ? outStr.UTF8String : NULL);
            } else {
                cb(ctx, NULL);
            }
        }
    });
}
