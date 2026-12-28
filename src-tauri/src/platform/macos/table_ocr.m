#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <Vision/Vision.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

// Read one bounded page at a time. No paths, shell, clipboard or network access.
static CGImageRef keyline_table_page(NSData *data, size_t page) {
    if (!page) {
        CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
        if (!source) return NULL;
        NSDictionary *opts = @{
            (__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
            (__bridge NSString *)kCGImageSourceCreateThumbnailWithTransform: @YES,
            (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize: @3200
        };
        CGImageRef image = CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)opts);
        CFRelease(source);
        return image;
    }

    CGDataProviderRef provider = CGDataProviderCreateWithCFData((__bridge CFDataRef)data);
    if (!provider) return NULL;
    CGPDFDocumentRef document = CGPDFDocumentCreateWithProvider(provider);
    CGDataProviderRelease(provider);
    if (!document) return NULL;
    CGPDFPageRef pdf = CGPDFDocumentGetPage(document, page);
    CGImageRef image = NULL;
    if (pdf && CGPDFDocumentIsUnlocked(document)) {
        CGRect rect = CGPDFPageGetBoxRect(pdf, kCGPDFCropBox);
        double length = MAX(rect.size.width, rect.size.height);
        if (isfinite(length) && length > 0 && rect.size.width > 0 && rect.size.height > 0) {
            double scale = 2600 / length;
            CGRect dst = CGRectMake(0, 0, ceil(rect.size.width * scale), ceil(rect.size.height * scale));
            if (CGPDFPageGetRotationAngle(pdf) % 180) dst.size = CGSizeMake(dst.size.height, dst.size.width);
            CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
            CGContextRef context = CGBitmapContextCreate(NULL, dst.size.width, dst.size.height,
                8, 0, rgb, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
            CGColorSpaceRelease(rgb);
            if (context) {
                CGContextSetRGBFillColor(context, 1, 1, 1, 1);
                CGContextFillRect(context, dst);
                // The PDF drawing transform fits oversized pages but does not
                // enlarge a small page. Render at OCR resolution explicitly.
                CGRect target = CGRectMake(0, 0, dst.size.width / scale, dst.size.height / scale);
                CGContextScaleCTM(context, scale, scale);
                CGContextConcatCTM(context, CGPDFPageGetDrawingTransform(pdf, kCGPDFCropBox, target, 0, true));
                CGContextDrawPDFPage(context, pdf);
                image = CGBitmapContextCreateImage(context);
                CGContextRelease(context);
            }
        }
    }
    CGPDFDocumentRelease(document);
    return image;
}

char *keyline_table_ocr(const uint8_t *bytes, size_t len, size_t page) {
    @autoreleasepool {
        if (!len || !bytes || page > 20) return NULL;
        @try {
            NSData *data = [NSData dataWithBytesNoCopy:(void *)bytes length:len freeWhenDone:NO];
            CGImageRef image = keyline_table_page(data, page);
            if (!image) return NULL;
            size_t width = CGImageGetWidth(image);
            size_t height = CGImageGetHeight(image);
            VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:image options:@{}];
            CGImageRelease(image);
            VNRecognizeTextRequest *request = [[VNRecognizeTextRequest alloc] init];
            request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
            request.recognitionLanguages = @[@"zh-Hans", @"en-US"];
            request.usesLanguageCorrection = NO;
            if (![handler performRequests:@[request] error:NULL] || request.results.count > 10000) return NULL;
            NSMutableArray *boxes = [NSMutableArray array];
            for (VNRecognizedTextObservation *observation in request.results) {
                VNRecognizedText *candidate = [observation topCandidates:1].firstObject;
                if (candidate.string.length == 0) continue;
                CGRect r = observation.boundingBox;
                [boxes addObject:@{@"text": candidate.string, @"x": @(r.origin.x * width),
                    @"y": @(r.origin.y * height), @"width": @(r.size.width * width), @"height": @(r.size.height * height)}];
            }
            NSData *json = [NSJSONSerialization dataWithJSONObject:boxes options:0 error:NULL];
            if (!json || json.length > 4 * 1024 * 1024) return NULL;
            return strndup(json.bytes, json.length);
        } @catch (NSException *exception) {
            return NULL;
        }
    }
}

char *keyline_quick_ocr(const uint8_t *bytes, size_t len) {
    @autoreleasepool {
        if (!len || !bytes) return NULL;
        @try {
            NSData *data = [NSData dataWithBytesNoCopy:(void *)bytes length:len freeWhenDone:NO];
            CGImageRef image = keyline_table_page(data, 0);
            if (!image) return NULL;
            size_t width = CGImageGetWidth(image);
            size_t height = CGImageGetHeight(image);
            VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:image options:@{}];
            CGImageRelease(image);
            VNRecognizeTextRequest *request = [[VNRecognizeTextRequest alloc] init];
            request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
            request.recognitionLanguages = @[@"zh-Hans", @"zh-Hant", @"en-US", @"ja-JP", @"ko-KR"];
            request.usesLanguageCorrection = YES;
            if (@available(macOS 13.0, *)) {
                if ([request respondsToSelector:@selector(setAutomaticallyDetectsLanguage:)]) {
                    request.automaticallyDetectsLanguage = YES;
                }
            }
            if (![handler performRequests:@[request] error:NULL] || request.results.count > 10000) return NULL;
            NSMutableArray *boxes = [NSMutableArray array];
            for (VNRecognizedTextObservation *observation in request.results) {
                VNRecognizedText *candidate = [observation topCandidates:1].firstObject;
                if (candidate.string.length == 0) continue;
                CGRect r = observation.boundingBox;
                [boxes addObject:@{@"text": candidate.string, @"x": @(r.origin.x * width),
                    @"y": @(r.origin.y * height), @"width": @(r.size.width * width), @"height": @(r.size.height * height)}];
            }
            NSData *json = [NSJSONSerialization dataWithJSONObject:boxes options:0 error:NULL];
            if (!json || json.length > 4 * 1024 * 1024) return NULL;
            return strndup(json.bytes, json.length);
        } @catch (NSException *exception) {
            return NULL;
        }
    }
}
