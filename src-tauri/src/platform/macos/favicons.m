#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <WebKit/WebKit.h>
#import <stddef.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>

extern NSView * _Nullable keyline_browser_backstage_view(void);

void keyline_favicon_free_bytes(uint8_t *ptr) {
    if (ptr != NULL) {
        free(ptr);
    }
}

void keyline_favicon_free_string(char *ptr) {
    if (ptr != NULL) {
        free(ptr);
    }
}

static char *keyline_favicon_strdup(NSString * _Nullable str) {
    if (str == nil) {
        return NULL;
    }
    const char *utf8 = str.UTF8String;
    if (utf8 == NULL) {
        return NULL;
    }
    return strdup(utf8);
}

static BOOL keyline_bytes_look_like_png(const uint8_t *bytes, size_t len) {
    static const uint8_t kPngMagic[8] = {0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A};
    return bytes != NULL && len >= 24 && memcmp(bytes, kPngMagic, 8) == 0;
}

static BOOL keyline_bytes_look_like_svg(const uint8_t *bytes, size_t len) {
    if (bytes == NULL || len < 16 || len > 131072) {
        return NO;
    }
    size_t probeLen = len < 1024 ? len : 1024;
    NSString *prefix = [[NSString alloc] initWithBytes:bytes length:probeLen encoding:NSUTF8StringEncoding];
    if (prefix == nil) {
        prefix = [[NSString alloc] initWithBytes:bytes length:probeLen encoding:NSISOLatin1StringEncoding];
    }
    if (prefix == nil) {
        return NO;
    }
    NSString *trimmed = [prefix stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]].lowercaseString;
    if ([trimmed hasPrefix:@"<svg"]) {
        return YES;
    }
    if ([trimmed hasPrefix:@"<?xml"] || [trimmed hasPrefix:@"<!--"] || [trimmed hasPrefix:@"<!doctype svg"]) {
        return [trimmed rangeOfString:@"<svg"].location != NSNotFound;
    }
    return NO;
}

static NSData * _Nullable keyline_encode_cgimage_square_png(CGImageRef cgImg) {
    if (cgImg == NULL) {
        return nil;
    }
    size_t srcW = CGImageGetWidth(cgImg);
    size_t srcH = CGImageGetHeight(cgImg);
    if (srcW < 8 || srcH < 8 || srcW > 4096 || srcH > 4096) {
        return nil;
    }

    size_t maxDim = srcW > srcH ? srcW : srcH;
    size_t targetSize = 64;
    if (srcW == srcH && srcW >= 16 && srcW <= 64) {
        targetSize = srcW;
    } else if (maxDim <= 32) {
        targetSize = 32;
    }

    CGColorSpaceRef colorSpace = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    if (colorSpace == NULL) {
        colorSpace = CGColorSpaceCreateDeviceRGB();
    }
    if (colorSpace == NULL) {
        return nil;
    }

    CGContextRef ctx = CGBitmapContextCreate(
        NULL,
        targetSize,
        targetSize,
        8,
        targetSize * 4,
        colorSpace,
        (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big
    );
    CGColorSpaceRelease(colorSpace);
    if (ctx == NULL) {
        return nil;
    }

    CGContextClearRect(ctx, CGRectMake(0, 0, (CGFloat)targetSize, (CGFloat)targetSize));
    CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);

    CGFloat scale = MIN((CGFloat)targetSize / (CGFloat)srcW, (CGFloat)targetSize / (CGFloat)srcH);
    CGFloat drawW = floor((CGFloat)srcW * scale + 0.5);
    CGFloat drawH = floor((CGFloat)srcH * scale + 0.5);
    if (drawW < 1.0) drawW = 1.0;
    if (drawH < 1.0) drawH = 1.0;
    CGFloat drawX = floor(((CGFloat)targetSize - drawW) * 0.5);
    CGFloat drawY = floor(((CGFloat)targetSize - drawH) * 0.5);

    CGContextDrawImage(ctx, CGRectMake(drawX, drawY, drawW, drawH), cgImg);
    CGImageRef outCg = CGBitmapContextCreateImage(ctx);
    CGContextRelease(ctx);
    if (outCg == NULL) {
        return nil;
    }

    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:outCg];
    CGImageRelease(outCg);
    if (rep == nil) {
        return nil;
    }
    return [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
}

static NSInteger keyline_favicon_rep_score(NSInteger width, NSInteger height) {
    NSInteger dim = width > height ? width : height;
    if (dim < 8 || dim > 4096) {
        return -1;
    }
    if (dim >= 32 && dim <= 64) {
        return 40000 + dim;
    }
    if (dim > 64 && dim <= 128) {
        return 30000 + (256 - dim);
    }
    if (dim >= 16 && dim < 32) {
        return 20000 + dim;
    }
    if (dim > 128) {
        return 10000 + (4096 - dim);
    }
    return dim;
}

@interface KeylineSvgRasterizer : NSObject <WKNavigationDelegate>
@property (nonatomic, strong, nullable) WKWebView *webView;
@property (nonatomic, copy) void (^completion)(NSData * _Nullable pngData);
@property (nonatomic, assign) BOOL finished;
@end

@implementation KeylineSvgRasterizer

- (void)finishWithData:(NSData * _Nullable)data {
    if (_finished) {
        return;
    }
    _finished = YES;
    WKWebView *wv = _webView;
    _webView = nil;
    if (wv != nil) {
        wv.navigationDelegate = nil;
        [wv stopLoading];
        [wv removeFromSuperview];
    }
    void (^cb)(NSData * _Nullable) = _completion;
    _completion = nil;
    if (cb != nil) {
        cb(data);
    }
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    if (_finished) {
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(30 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
        if (self.finished || self.webView == nil) {
            return;
        }
        WKSnapshotConfiguration *cfg = [[WKSnapshotConfiguration alloc] init];
        cfg.rect = NSMakeRect(0, 0, 64, 64);
        cfg.snapshotWidth = @64;
        [webView takeSnapshotWithConfiguration:cfg completionHandler:^(NSImage * _Nullable image, NSError * _Nullable error) {
            if (error != nil || image == nil) {
                [self finishWithData:nil];
                return;
            }
            CGImageRef cgImg = [image CGImageForProposedRect:NULL context:nil hints:nil];
            NSData *png = keyline_encode_cgimage_square_png(cgImg);
            [self finishWithData:png];
        }];
    });
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self finishWithData:nil];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self finishWithData:nil];
}

@end

static NSData * _Nullable keyline_rasterize_svg_data(NSData *svgData) {
    // Only rasterize via WKWebView from background threads while the AppKit run loop is active.
    if (svgData == nil || svgData.length == 0 || svgData.length > 131072) {
        return nil;
    }
    if ([NSThread isMainThread] || NSApp == nil || !NSApp.isRunning) {
        return nil;
    }

    NSString *b64 = [svgData base64EncodedStringWithOptions:0];
    if (b64.length == 0) {
        return nil;
    }
    // Render inside <img> with JS disabled so SVG scripts and external fetches are blocked by WebKit.
    NSString *html = [NSString stringWithFormat:
        @"<!doctype html><html><head><meta charset='utf-8'>"
        @"<style>html,body{margin:0;padding:0;width:64px;height:64px;background:transparent;overflow:hidden;display:flex;align-items:center;justify-content:center;}"
        @"img{width:64px;height:64px;object-fit:contain;display:block;}</style>"
        @"</head><body><img src='data:image/svg+xml;base64,%@'></body></html>",
        b64
    ];

    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block NSData *resultPng = nil;

    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
            config.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
            config.defaultWebpagePreferences.allowsContentJavaScript = NO;

            WKWebView *wv = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 64, 64) configuration:config];
            @try {
                [wv setValue:@NO forKey:@"drawsBackground"];
            } @catch (NSException * __unused ex) {
            }

            NSView *backstage = keyline_browser_backstage_view();
            if (backstage != nil) {
                [backstage addSubview:wv];
            }

            KeylineSvgRasterizer *rasterizer = [[KeylineSvgRasterizer alloc] init];
            rasterizer.webView = wv;
            // Retain rasterizer through completion block until finishWithData clears it.
            __block KeylineSvgRasterizer *retained = rasterizer;
            rasterizer.completion = ^(NSData * _Nullable pngData) {
                resultPng = pngData;
                retained = nil;
                dispatch_semaphore_signal(sem);
            };
            wv.navigationDelegate = rasterizer;
            [wv loadHTMLString:html baseURL:nil];

            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2200 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
                [retained finishWithData:nil];
            });
        }
    });

    dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2500 * NSEC_PER_MSEC));
    if (dispatch_semaphore_wait(sem, deadline) != 0) {
        return nil;
    }
    return resultPng;
}

int keyline_favicon_normalize_png(
    const uint8_t *raw_bytes,
    size_t raw_len,
    uint8_t **out_png,
    size_t *out_png_len
) {
    @autoreleasepool {
        if (raw_bytes == NULL || raw_len == 0 || out_png == NULL || out_png_len == NULL) {
            return -1;
        }
        *out_png = NULL;
        *out_png_len = 0;

        NSData *inputData = [NSData dataWithBytes:raw_bytes length:raw_len];
        if (inputData == nil || inputData.length == 0) {
            return -1;
        }

        // Fast path: already a valid square PNG between 16x16 and 64x64 (e.g. Chrome Favicons DB).
        if (keyline_bytes_look_like_png(raw_bytes, raw_len)) {
            NSBitmapImageRep *pngRep = [NSBitmapImageRep imageRepWithData:inputData];
            if (pngRep != nil && pngRep.pixelsWide >= 16 && pngRep.pixelsWide <= 64 && pngRep.pixelsWide == pngRep.pixelsHigh) {
                uint8_t *buf = (uint8_t *)malloc(raw_len);
                if (buf == NULL) {
                    return -1;
                }
                memcpy(buf, raw_bytes, raw_len);
                *out_png = buf;
                *out_png_len = raw_len;
                return 0;
            }
        }

        NSData *normalizedPng = nil;
        if (keyline_bytes_look_like_svg(raw_bytes, raw_len)) {
            normalizedPng = keyline_rasterize_svg_data(inputData);
        } else {
            NSImage *img = [[NSImage alloc] initWithData:inputData];
            if (img != nil && img.representations.count > 0) {
                NSImageRep *bestRep = nil;
                NSInteger bestScore = -1;
                for (NSImageRep *rep in img.representations) {
                    NSInteger w = rep.pixelsWide > 0 ? rep.pixelsWide : (NSInteger)llround(rep.size.width);
                    NSInteger h = rep.pixelsHigh > 0 ? rep.pixelsHigh : (NSInteger)llround(rep.size.height);
                    NSInteger score = keyline_favicon_rep_score(w, h);
                    if (score > bestScore) {
                        bestScore = score;
                        bestRep = rep;
                    }
                }
                CGImageRef cgImg = NULL;
                if (bestRep != nil) {
                    cgImg = [bestRep CGImageForProposedRect:NULL context:nil hints:nil];
                }
                if (cgImg == NULL) {
                    cgImg = [img CGImageForProposedRect:NULL context:nil hints:nil];
                }
                if (cgImg != NULL) {
                    normalizedPng = keyline_encode_cgimage_square_png(cgImg);
                }
            }
        }

        if (normalizedPng == nil || normalizedPng.length == 0) {
            return -1;
        }
        uint8_t *buf = (uint8_t *)malloc(normalizedPng.length);
        if (buf == NULL) {
            return -1;
        }
        memcpy(buf, normalizedPng.bytes, normalizedPng.length);
        *out_png = buf;
        *out_png_len = normalizedPng.length;
        return 0;
    }
}

@interface KeylineFaviconDownloadDelegate : NSObject <NSURLSessionDataDelegate>
@property (nonatomic, assign) size_t maxBytes;
@property (nonatomic, assign) BOOL allowTruncate;
@property (nonatomic, assign) NSInteger redirectCount;
@property (nonatomic, assign) NSInteger statusCode;
@property (nonatomic, copy, nullable) NSString *contentType;
@property (nonatomic, copy, nullable) NSString *finalUrl;
@property (nonatomic, strong) NSMutableData *buffer;
@property (nonatomic, assign) BOOL truncatedOk;
@property (nonatomic, assign) BOOL overflowed;
@property (nonatomic, assign) BOOL failed;
@property (nonatomic, strong) dispatch_semaphore_t doneSem;
@end

@implementation KeylineFaviconDownloadDelegate

- (instancetype)initWithMaxBytes:(size_t)maxBytes allowTruncate:(BOOL)allowTruncate {
    self = [super init];
    if (self != nil) {
        _maxBytes = maxBytes;
        _allowTruncate = allowTruncate;
        _buffer = [NSMutableData data];
        _doneSem = dispatch_semaphore_create(0);
    }
    return self;
}

- (void)URLSession:(NSURLSession *)session
              task:(NSURLSessionTask *)task
willPerformHTTPRedirection:(NSHTTPURLResponse *)response
        newRequest:(NSURLRequest *)request
 completionHandler:(void (^)(NSURLRequest * _Nullable))completionHandler {
    NSString *scheme = request.URL.scheme.lowercaseString;
    BOOL safeScheme = [scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"];
    if (!safeScheme || _redirectCount >= 5) {
        completionHandler(nil);
        return;
    }
    _redirectCount += 1;
    completionHandler(request);
}

- (void)URLSession:(NSURLSession *)session
          dataTask:(NSURLSessionDataTask *)dataTask
didReceiveResponse:(NSURLResponse *)response
 completionHandler:(void (^)(NSURLSessionResponseDisposition))completionHandler {
    if ([response isKindOfClass:[NSHTTPURLResponse class]]) {
        NSHTTPURLResponse *http = (NSHTTPURLResponse *)response;
        _statusCode = http.statusCode;
        _contentType = http.MIMEType ?: [http valueForHTTPHeaderField:@"Content-Type"];
    }
    _finalUrl = response.URL.absoluteString;

    if (!_allowTruncate && response.expectedContentLength > 0 && (size_t)response.expectedContentLength > _maxBytes) {
        _overflowed = YES;
        completionHandler(NSURLSessionResponseCancel);
        return;
    }
    completionHandler(NSURLSessionResponseAllow);
}

- (void)URLSession:(NSURLSession *)session
          dataTask:(NSURLSessionDataTask *)dataTask
    didReceiveData:(NSData *)data {
    if (data.length == 0) {
        return;
    }
    size_t remaining = _maxBytes > _buffer.length ? (_maxBytes - _buffer.length) : 0;
    if (data.length <= remaining) {
        [_buffer appendData:data];
    } else if (_allowTruncate) {
        if (remaining > 0) {
            [_buffer appendBytes:data.bytes length:remaining];
        }
        _truncatedOk = YES;
        [dataTask cancel];
        return;
    } else {
        _overflowed = YES;
        [dataTask cancel];
        return;
    }

    // For HTML head discovery, stop as soon as </head> has arrived.
    if (_allowTruncate && _buffer.length >= 256) {
        static const char kHeadEndLower[] = "</head>";
        static const char kHeadEndUpper[] = "</HEAD>";
        NSData *needleLower = [NSData dataWithBytesNoCopy:(void *)kHeadEndLower length:7 freeWhenDone:NO];
        NSData *needleUpper = [NSData dataWithBytesNoCopy:(void *)kHeadEndUpper length:7 freeWhenDone:NO];
        NSRange searchRange = NSMakeRange(0, _buffer.length);
        if ([_buffer rangeOfData:needleLower options:0 range:searchRange].location != NSNotFound
            || [_buffer rangeOfData:needleUpper options:0 range:searchRange].location != NSNotFound) {
            _truncatedOk = YES;
            [dataTask cancel];
        }
    }
}

- (void)URLSession:(NSURLSession *)session
              task:(NSURLSessionTask *)task
didCompleteWithError:(NSError *)error {
    if (error != nil && !_truncatedOk) {
        _failed = YES;
    }
    dispatch_semaphore_signal(_doneSem);
}

@end

static NSString * _Nullable keyline_wk_cookie_header_for_url(NSURL *targetURL) {
    if (targetURL == nil || [NSThread isMainThread] || NSApp == nil || !NSApp.isRunning) {
        return nil;
    }
    NSString *host = targetURL.host.lowercaseString;
    if (host.length == 0) {
        return nil;
    }
    NSString *path = targetURL.path.length > 0 ? targetURL.path : @"/";
    BOOL isHttps = [targetURL.scheme.lowercaseString isEqualToString:@"https"];
    NSDate *now = [NSDate date];

    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block NSString *header = nil;

    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            WKHTTPCookieStore *store = [WKWebsiteDataStore defaultDataStore].httpCookieStore;
            if (store == nil) {
                dispatch_semaphore_signal(sem);
                return;
            }
            [store getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
                @autoreleasepool {
                    NSMutableArray<NSHTTPCookie *> *matched = [NSMutableArray array];
                    for (NSHTTPCookie *cookie in cookies) {
                        if (cookie.isSecure && !isHttps) {
                            continue;
                        }
                        if (cookie.expiresDate != nil && [cookie.expiresDate compare:now] == NSOrderedAscending) {
                            continue;
                        }
                        NSString *rawDomain = cookie.domain.lowercaseString;
                        if (rawDomain.length == 0) {
                            continue;
                        }
                        BOOL domainMatch = NO;
                        if ([rawDomain hasPrefix:@"."]) {
                            NSString *bare = [rawDomain substringFromIndex:1];
                            domainMatch = [host isEqualToString:bare] || [host hasSuffix:rawDomain];
                        } else {
                            domainMatch = [host isEqualToString:rawDomain];
                        }
                        if (!domainMatch) {
                            continue;
                        }
                        NSString *cookiePath = cookie.path.length > 0 ? cookie.path : @"/";
                        if (![path hasPrefix:cookiePath]) {
                            continue;
                        }
                        [matched addObject:cookie];
                    }
                    if (matched.count > 0) {
                        NSDictionary<NSString *, NSString *> *fields = [NSHTTPCookie requestHeaderFieldsWithCookies:matched];
                        header = fields[@"Cookie"];
                    }
                    dispatch_semaphore_signal(sem);
                }
            }];
        }
    });

    dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1000 * NSEC_PER_MSEC));
    if (dispatch_semaphore_wait(sem, deadline) != 0) {
        return nil;
    }
    return header;
}

int keyline_favicon_http_get(
    const char *url_utf8,
    int timeout_ms,
    size_t max_bytes,
    int allow_truncate,
    int use_wk_cookies,
    int *out_status,
    char **out_content_type,
    char **out_final_url,
    uint8_t **out_body,
    size_t *out_body_len
) {
    @autoreleasepool {
        if (out_status != NULL) *out_status = 0;
        if (out_content_type != NULL) *out_content_type = NULL;
        if (out_final_url != NULL) *out_final_url = NULL;
        if (out_body != NULL) *out_body = NULL;
        if (out_body_len != NULL) *out_body_len = 0;

        if (url_utf8 == NULL || max_bytes == 0) {
            return -1;
        }
        NSString *urlStr = [NSString stringWithUTF8String:url_utf8];
        NSURL *url = urlStr != nil ? [NSURL URLWithString:urlStr] : nil;
        if (url == nil) {
            return -1;
        }
        NSString *scheme = url.scheme.lowercaseString;
        if (![scheme isEqualToString:@"http"] && ![scheme isEqualToString:@"https"]) {
            return -1;
        }

        NSTimeInterval timeoutSec = MAX(1.0, (double)timeout_ms / 1000.0);
        NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration ephemeralSessionConfiguration];
        cfg.timeoutIntervalForRequest = timeoutSec;
        cfg.timeoutIntervalForResource = timeoutSec + 1.5;
        cfg.HTTPShouldSetCookies = NO;
        cfg.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;

        KeylineFaviconDownloadDelegate *delegate = [[KeylineFaviconDownloadDelegate alloc]
            initWithMaxBytes:max_bytes
               allowTruncate:(allow_truncate != 0)];

        NSOperationQueue *delegateQueue = [[NSOperationQueue alloc] init];
        delegateQueue.maxConcurrentOperationCount = 1;
        NSURLSession *session = [NSURLSession sessionWithConfiguration:cfg delegate:delegate delegateQueue:delegateQueue];

        NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url
                                                           cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                       timeoutInterval:timeoutSec];
        req.HTTPMethod = @"GET";
        [req setValue:@"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
   forHTTPHeaderField:@"User-Agent"];
        if (allow_truncate != 0) {
            [req setValue:@"text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" forHTTPHeaderField:@"Accept"];
        } else {
            [req setValue:@"image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8" forHTTPHeaderField:@"Accept"];
        }
        if (use_wk_cookies != 0) {
            NSString *cookieHeader = keyline_wk_cookie_header_for_url(url);
            if (cookieHeader.length > 0) {
                [req setValue:cookieHeader forHTTPHeaderField:@"Cookie"];
            }
        }

        NSURLSessionDataTask *task = [session dataTaskWithRequest:req];
        [task resume];

        dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, (int64_t)((timeoutSec + 2.0) * (double)NSEC_PER_SEC));
        BOOL timedOut = dispatch_semaphore_wait(delegate.doneSem, deadline) != 0;
        if (timedOut) {
            [task cancel];
        }
        [session invalidateAndCancel];

        if (timedOut || delegate.failed || delegate.overflowed) {
            return -1;
        }

        if (out_status != NULL) {
            *out_status = (int)delegate.statusCode;
        }
        if (out_content_type != NULL && delegate.contentType.length > 0) {
            *out_content_type = keyline_favicon_strdup(delegate.contentType);
        }
        if (out_final_url != NULL && delegate.finalUrl.length > 0) {
            *out_final_url = keyline_favicon_strdup(delegate.finalUrl);
        }
        if (out_body != NULL && out_body_len != NULL && delegate.buffer.length > 0) {
            uint8_t *buf = (uint8_t *)malloc(delegate.buffer.length);
            if (buf == NULL) {
                return -1;
            }
            memcpy(buf, delegate.buffer.bytes, delegate.buffer.length);
            *out_body = buf;
            *out_body_len = delegate.buffer.length;
        }
        return 0;
    }
}
