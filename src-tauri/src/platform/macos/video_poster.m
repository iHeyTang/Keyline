#import <AVFoundation/AVFoundation.h>
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreMedia/CoreMedia.h>
#import <Foundation/Foundation.h>
#import <math.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>

typedef struct {
    double mean;
    double stdDev;
    double nonDarkRatio;
    double nonBrightRatio;
    double score;
    BOOL clearlyVisible;
} KeylineFrameStats;

static KeylineFrameStats keyline_analyze_cgimage(CGImageRef image) {
    KeylineFrameStats stats = {0.0, 0.0, 0.0, 0.0, -1.0, NO};
    if (image == NULL) {
        return stats;
    }

    const size_t grid = 32;
    uint8_t pixels[32 * 32];
    memset(pixels, 0, sizeof(pixels));

    CGColorSpaceRef graySpace = CGColorSpaceCreateDeviceGray();
    if (graySpace == NULL) {
        return stats;
    }

    CGContextRef ctx = CGBitmapContextCreate(
        pixels,
        grid,
        grid,
        8,
        grid,
        graySpace,
        (CGBitmapInfo)kCGImageAlphaNone
    );
    CGColorSpaceRelease(graySpace);
    if (ctx == NULL) {
        return stats;
    }

    CGContextSetInterpolationQuality(ctx, kCGInterpolationLow);
    CGContextDrawImage(ctx, CGRectMake(0, 0, (CGFloat)grid, (CGFloat)grid), image);
    CGContextRelease(ctx);

    const size_t total = grid * grid;
    double sum = 0.0;
    size_t nonDark = 0;
    size_t nonBright = 0;
    for (size_t i = 0; i < total; i++) {
        uint8_t v = pixels[i];
        sum += (double)v;
        if (v >= 24) nonDark++;
        if (v <= 238) nonBright++;
    }
    double mean = sum / (double)total;
    double varSum = 0.0;
    for (size_t i = 0; i < total; i++) {
        double diff = (double)pixels[i] - mean;
        varSum += diff * diff;
    }
    double stdDev = sqrt(varSum / (double)total);
    double nonDarkRatio = (double)nonDark / (double)total;
    double nonBrightRatio = (double)nonBright / (double)total;

    stats.mean = mean;
    stats.stdDev = stdDev;
    stats.nonDarkRatio = nonDarkRatio;
    stats.nonBrightRatio = nonBrightRatio;
    stats.score = stdDev + fmin(mean, 255.0 - mean) * 0.35 + nonDarkRatio * 12.0;
    stats.clearlyVisible = (
        mean >= 16.0 &&
        mean <= 244.0 &&
        stdDev >= 14.0 &&
        nonDarkRatio >= 0.15 &&
        nonBrightRatio >= 0.15
    );
    return stats;
}

static NSData * _Nullable keyline_encode_cgimage_jpeg(CGImageRef image, int maxDimension) {
    if (image == NULL) {
        return nil;
    }
    size_t srcW = CGImageGetWidth(image);
    size_t srcH = CGImageGetHeight(image);
    if (srcW == 0 || srcH == 0) {
        return nil;
    }

    size_t limit = maxDimension > 64 ? (size_t)maxDimension : 960;
    CGImageAlphaInfo alphaInfo = CGImageGetAlphaInfo(image);
    BOOL isOpaque = (
        alphaInfo == kCGImageAlphaNone ||
        alphaInfo == kCGImageAlphaNoneSkipLast ||
        alphaInfo == kCGImageAlphaNoneSkipFirst
    );

    CGImageRef target = image;
    CGImageRef ownedScaled = NULL;

    if (srcW > limit || srcH > limit || !isOpaque) {
        double scale = 1.0;
        if (srcW > limit || srcH > limit) {
            double sx = (double)limit / (double)srcW;
            double sy = (double)limit / (double)srcH;
            scale = sx < sy ? sx : sy;
        }
        size_t dstW = (size_t)llround((double)srcW * scale);
        size_t dstH = (size_t)llround((double)srcH * scale);
        if (dstW < 1) dstW = 1;
        if (dstH < 1) dstH = 1;

        CGColorSpaceRef colorSpace = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        if (colorSpace == NULL) {
            colorSpace = CGColorSpaceCreateDeviceRGB();
        }
        if (colorSpace != NULL) {
            CGContextRef ctx = CGBitmapContextCreate(
                NULL,
                dstW,
                dstH,
                8,
                dstW * 4,
                colorSpace,
                (CGBitmapInfo)kCGImageAlphaNoneSkipLast | kCGBitmapByteOrder32Big
            );
            CGColorSpaceRelease(colorSpace);
            if (ctx != NULL) {
                CGContextSetRGBFillColor(ctx, 13.0 / 255.0, 15.0 / 255.0, 19.0 / 255.0, 1.0);
                CGContextFillRect(ctx, CGRectMake(0, 0, (CGFloat)dstW, (CGFloat)dstH));
                CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);
                CGContextDrawImage(ctx, CGRectMake(0, 0, (CGFloat)dstW, (CGFloat)dstH), image);
                ownedScaled = CGBitmapContextCreateImage(ctx);
                CGContextRelease(ctx);
                if (ownedScaled != NULL) {
                    target = ownedScaled;
                }
            }
        }
    }

    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:target];
    if (ownedScaled != NULL) {
        CGImageRelease(ownedScaled);
    }
    if (rep == nil) {
        return nil;
    }
    NSDictionary *props = @{ NSImageCompressionFactor: @(0.82) };
    return [rep representationUsingType:NSBitmapImageFileTypeJPEG properties:props];
}

static CGImageRef _Nullable keyline_extract_embedded_artwork(AVAsset *asset) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    NSArray<AVMetadataItem *> *common = asset.commonMetadata;
#pragma clang diagnostic pop
    if (common.count == 0) {
        return NULL;
    }
    NSArray<AVMetadataItem *> *artworks = [AVMetadataItem metadataItemsFromArray:common
                                                                         withKey:AVMetadataCommonKeyArtwork
                                                                        keySpace:AVMetadataKeySpaceCommon];
    for (AVMetadataItem *item in artworks) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        NSData *data = item.dataValue;
#pragma clang diagnostic pop
        if (![data isKindOfClass:[NSData class]] || data.length == 0) {
            continue;
        }
        NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:data];
        if (rep != nil && rep.CGImage != NULL) {
            return CGImageRetain(rep.CGImage);
        }
    }
    return NULL;
}

static CGImageRef _Nullable keyline_generate_frame_at_seconds(
    AVAssetImageGenerator *generator,
    double seconds
) {
    CMTime requested = CMTimeMakeWithSeconds(seconds < 0.0 ? 0.0 : seconds, 600);
    __block CGImageRef captured = NULL;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    [generator generateCGImageAsynchronouslyForTime:requested
                                  completionHandler:^(CGImageRef _Nullable image, CMTime actualTime, NSError * _Nullable error) {
        (void)actualTime;
        (void)error;
        if (image != NULL) {
            captured = CGImageRetain(image);
        }
        dispatch_semaphore_signal(sem);
    }];
    long timedOut = dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(4 * NSEC_PER_SEC)));
    if (timedOut != 0) {
        [generator cancelAllCGImageGeneration];
        return NULL;
    }
    return captured;
}

/// Extracts a poster JPEG from a local video file via AVFoundation.
/// Priority 1: Embedded artwork metadata (`AVMetadataCommonKeyArtwork`).
/// Priority 2: Smart non-black frame sampling via `AVAssetImageGenerator` (skips black fade-ins).
/// Returns a newly allocated JPEG byte buffer (freed with `free()`), setting `*out_len`.
/// Returns NULL on unsupported container/codec or extraction error.
uint8_t * _Nullable keyline_extract_video_poster_jpeg(
    const char * _Nullable video_path,
    int max_dimension,
    size_t * _Nullable out_len
) {
    if (out_len != NULL) {
        *out_len = 0;
    }
    if (video_path == NULL || out_len == NULL) {
        return NULL;
    }

    @autoreleasepool {
        NSString *path = [NSString stringWithUTF8String:video_path];
        if (path.length == 0) {
            return NULL;
        }
        NSURL *url = [NSURL fileURLWithPath:path];
        if (url == nil) {
            return NULL;
        }

        NSDictionary *assetOptions = @{ AVURLAssetPreferPreciseDurationAndTimingKey: @NO };
        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:url options:assetOptions];
        if (asset == nil) {
            return NULL;
        }

        // Load duration & commonMetadata asynchronously with bounded timeout.
        dispatch_semaphore_t metaSem = dispatch_semaphore_create(0);
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        [asset loadValuesAsynchronouslyForKeys:@[@"duration", @"commonMetadata"] completionHandler:^{
            dispatch_semaphore_signal(metaSem);
        }];
#pragma clang diagnostic pop
        if (dispatch_semaphore_wait(metaSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC))) != 0) {
            [asset cancelLoading];
            return NULL;
        }

        // 1. Check embedded cover artwork first.
        CGImageRef chosenImage = keyline_extract_embedded_artwork(asset);

        // 2. Otherwise sample candidate timestamps to skip black/white intro fade frames.
        if (chosenImage == NULL) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
            CMTime durationTime = asset.duration;
#pragma clang diagnostic pop
            double duration = (CMTIME_IS_NUMERIC(durationTime) && !CMTIME_IS_INDEFINITE(durationTime))
                ? CMTimeGetSeconds(durationTime)
                : 0.0;
            if (!isfinite(duration) || duration < 0.0) {
                duration = 0.0;
            }

            double candidates[5];
            size_t candidateCount = 0;
            double maxSample = duration > 0.1 ? (duration - 0.05) : 0.0;
            if (duration >= 4.0) {
                candidates[candidateCount++] = fmin(2.0, duration * 0.10);
                candidates[candidateCount++] = fmin(maxSample, duration * 0.22);
                candidates[candidateCount++] = fmin(maxSample, duration * 0.40);
                candidates[candidateCount++] = fmin(maxSample, 0.5);
                candidates[candidateCount++] = 0.0;
            } else if (duration >= 1.0) {
                candidates[candidateCount++] = fmin(maxSample, duration * 0.25);
                candidates[candidateCount++] = fmin(maxSample, duration * 0.55);
                candidates[candidateCount++] = fmin(maxSample, 0.15);
                candidates[candidateCount++] = 0.0;
            } else if (duration >= 0.2) {
                candidates[candidateCount++] = fmin(maxSample, duration * 0.30);
                candidates[candidateCount++] = 0.0;
            } else {
                candidates[candidateCount++] = 0.0;
            }

            AVAssetImageGenerator *generator = [AVAssetImageGenerator assetImageGeneratorWithAsset:asset];
            generator.appliesPreferredTrackTransform = YES;
            int clampedMax = max_dimension > 64 ? max_dimension : 960;
            generator.maximumSize = CGSizeMake((CGFloat)clampedMax, (CGFloat)clampedMax);
            CMTime tolerance = CMTimeMakeWithSeconds(0.5, 600);
            generator.requestedTimeToleranceBefore = tolerance;
            generator.requestedTimeToleranceAfter = tolerance;

            CGImageRef bestFallback = NULL;
            double bestScore = -1.0;

            for (size_t i = 0; i < candidateCount; i++) {
                CGImageRef frame = keyline_generate_frame_at_seconds(generator, candidates[i]);
                if (frame == NULL) {
                    continue;
                }
                KeylineFrameStats stats = keyline_analyze_cgimage(frame);
                if (stats.clearlyVisible) {
                    chosenImage = frame;
                    break;
                }
                if (stats.score > bestScore) {
                    if (bestFallback != NULL) {
                        CGImageRelease(bestFallback);
                    }
                    bestFallback = frame;
                    bestScore = stats.score;
                } else {
                    CGImageRelease(frame);
                }
            }

            if (chosenImage == NULL) {
                chosenImage = bestFallback;
            } else if (bestFallback != NULL) {
                CGImageRelease(bestFallback);
            }
        }

        if (chosenImage == NULL) {
            return NULL;
        }

        NSData *jpegData = keyline_encode_cgimage_jpeg(chosenImage, max_dimension);
        CGImageRelease(chosenImage);
        if (jpegData == nil || jpegData.length == 0) {
            return NULL;
        }

        uint8_t *buffer = (uint8_t *)malloc(jpegData.length);
        if (buffer == NULL) {
            return NULL;
        }
        memcpy(buffer, jpegData.bytes, jpegData.length);
        *out_len = jpegData.length;
        return buffer;
    }
}
