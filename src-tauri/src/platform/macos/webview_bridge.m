#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <WebKit/WebKit.h>
#import <stddef.h>
#import <stdint.h>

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

void keyline_wkwebview_eval(
    void *wk_webview,
    const char *script_utf8,
    void *ctx,
    KeylineWkEvalCallback cb
) {
    if (cb == NULL) {
        return;
    }
    if (wk_webview == NULL || script_utf8 == NULL) {
        cb(ctx, NULL, "WKWebView or script pointer is null");
        return;
    }
    NSString *script = [NSString stringWithUTF8String:script_utf8];
    if (script == nil) {
        cb(ctx, NULL, "Script is not valid UTF-8");
        return;
    }
    WKWebView *wv = (__bridge WKWebView *)wk_webview;

    void (^runEval)(void) = ^{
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

void keyline_wkwebview_snapshot_png(
    void *wk_webview,
    void *ctx,
    KeylineWkSnapshotCallback cb
) {
    if (cb == NULL) {
        return;
    }
    if (wk_webview == NULL) {
        cb(ctx, NULL, 0, "WKWebView pointer is null");
        return;
    }
    WKWebView *wv = (__bridge WKWebView *)wk_webview;

    void (^runSnapshot)(void) = ^{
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
