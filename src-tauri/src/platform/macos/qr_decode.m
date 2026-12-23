#import <Foundation/Foundation.h>
#import <CoreImage/CoreImage.h>
#include <stdlib.h>
#include <string.h>

static NSArray<NSString *> *keyline_extract_qr_messages(CIDetector *detector, CIImage *image) {
    if (!detector || !image) return @[];
    NSArray<CIFeature *> *features = [detector featuresInImage:image];
    NSMutableArray<NSString *> *results = [NSMutableArray array];
    NSMutableSet<NSString *> *seen = [NSMutableSet set];
    for (CIFeature *feature in features) {
        if ([feature isKindOfClass:[CIQRCodeFeature class]]) {
            NSString *msg = ((CIQRCodeFeature *)feature).messageString;
            if (msg.length > 0 && ![seen containsObject:msg]) {
                [seen addObject:msg];
                [results addObject:msg];
            }
        }
    }
    return results;
}

/// Decodes one or more QR codes from raw image bytes (PNG/JPEG/WebP/TIFF/BMP/GIF).
/// Returns a newly allocated UTF-8 JSON array string (e.g. `["https://..."]`) that the caller frees with `free()`.
/// Returns NULL on error or if image could not be loaded.
char *keyline_decode_qr_image(const uint8_t *bytes, size_t len, size_t max_pixels) {
    @autoreleasepool {
        if (!bytes || len == 0) return NULL;
        NSData *data = [NSData dataWithBytes:bytes length:len];
        CIImage *image = [CIImage imageWithData:data];
        if (!image) return NULL;

        if (max_pixels > 0) {
            CGSize size = image.extent.size;
            if (!(size.width * size.height <= max_pixels)) return strdup("[]");
        }

        CIContext *context = [CIContext contextWithOptions:nil];
        NSDictionary *options = @{ CIDetectorAccuracy: CIDetectorAccuracyHigh };
        CIDetector *detector = [CIDetector detectorOfType:CIDetectorTypeQRCode
                                                  context:context
                                                  options:options];
        if (!detector) return NULL;

        NSArray<NSString *> *messages = keyline_extract_qr_messages(detector, image);
        if (messages.count == 0) {
            CIFilter *invert = [CIFilter filterWithName:@"CIColorInvert"];
            if (invert) {
                [invert setValue:image forKey:kCIInputImageKey];
                CIImage *inverted = invert.outputImage;
                if (inverted) {
                    messages = keyline_extract_qr_messages(detector, inverted);
                }
            }
        }

        NSError *err = nil;
        NSData *jsonData = [NSJSONSerialization dataWithJSONObject:messages options:0 error:&err];
        if (!jsonData || err) return NULL;

        char *out = (char *)malloc(jsonData.length + 1);
        if (!out) return NULL;
        memcpy(out, jsonData.bytes, jsonData.length);
        out[jsonData.length] = '\0';
        return out;
    }
}
