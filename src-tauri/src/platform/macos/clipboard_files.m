#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>

static BOOL keyline_pb_is_concealed(NSPasteboard *pb) {
    NSArray<NSPasteboardType> *types = pb.types;
    if (types == nil) {
        return YES;
    }
    for (NSPasteboardType t in types) {
        if ([t isEqualToString:@"org.nspasteboard.ConcealedType"] ||
            [t isEqualToString:@"com.agilebits.onepassword"]) {
            return YES;
        }
    }
    return NO;
}

static BOOL keyline_pb_has_file_urls(NSPasteboard *pb) {
    NSArray<NSPasteboardType> *types = pb.types;
    if (types == nil) {
        return NO;
    }
    for (NSPasteboardType t in types) {
        if ([t isEqualToString:NSPasteboardTypeFileURL] ||
            [t isEqualToString:@"NSFilenamesPboardType"]) {
            return YES;
        }
    }
    return NO;
}

static char * _Nullable keyline_pb_read_file_paths_json(NSPasteboard *pb) {
    if (pb == nil || keyline_pb_is_concealed(pb) || !keyline_pb_has_file_urls(pb)) {
        return NULL;
    }
    NSDictionary<NSPasteboardReadingOptionKey, id> *opts = @{
        NSPasteboardURLReadingFileURLsOnlyKey: @YES,
    };
    NSArray *objects = [pb readObjectsForClasses:@[[NSURL class]] options:opts];
    NSMutableArray<NSString *> *paths = [NSMutableArray array];
    NSMutableSet<NSString *> *seen = [NSMutableSet set];
    for (id obj in objects) {
        if (![obj isKindOfClass:[NSURL class]]) {
            continue;
        }
        NSURL *url = (NSURL *)obj;
        if (!url.isFileURL) {
            continue;
        }
        NSURL *resolved = [url filePathURL] ?: url;
        NSString *path = resolved.path;
        if (path.length == 0 || [seen containsObject:path]) {
            continue;
        }
        [seen addObject:path];
        [paths addObject:path];
        if (paths.count >= 64) {
            break;
        }
    }
    if (paths.count == 0) {
        id plist = [pb propertyListForType:@"NSFilenamesPboardType"];
        if ([plist isKindOfClass:[NSArray class]]) {
            for (id item in (NSArray *)plist) {
                if (![item isKindOfClass:[NSString class]]) {
                    continue;
                }
                NSString *path = (NSString *)item;
                if (path.length == 0 || [seen containsObject:path]) {
                    continue;
                }
                [seen addObject:path];
                [paths addObject:path];
                if (paths.count >= 64) {
                    break;
                }
            }
        }
    }
    if (paths.count == 0) {
        return NULL;
    }
    NSData *json = [NSJSONSerialization dataWithJSONObject:paths options:0 error:nil];
    if (json == nil || json.length == 0) {
        return NULL;
    }
    char *buf = (char *)malloc(json.length + 1);
    if (buf == NULL) {
        return NULL;
    }
    memcpy(buf, json.bytes, json.length);
    buf[json.length] = '\0';
    return buf;
}

static int keyline_pb_write_file_paths(
    NSPasteboard *pb,
    const char * const *paths,
    int count,
    int include_image_bitmap
) {
    if (pb == nil || paths == NULL || count <= 0) {
        return 0;
    }
    NSMutableArray<NSURL *> *urls = [NSMutableArray arrayWithCapacity:(NSUInteger)count];
    for (int i = 0; i < count; i++) {
        if (paths[i] == NULL) {
            continue;
        }
        NSString *path = [NSString stringWithUTF8String:paths[i]];
        if (path.length == 0) {
            continue;
        }
        NSURL *url = [NSURL fileURLWithPath:path];
        if (url != nil) {
            [urls addObject:url];
        }
    }
    if (urls.count == 0) {
        return 0;
    }
    [pb clearContents];
    BOOL ok = [pb writeObjects:urls];
    if (!ok) {
        return 0;
    }
    if (include_image_bitmap && urls.count == 1) {
        NSString *ext = urls[0].pathExtension.lowercaseString;
        if ([ext isEqualToString:@"png"] || [ext isEqualToString:@"jpg"] ||
            [ext isEqualToString:@"jpeg"] || [ext isEqualToString:@"webp"] ||
            [ext isEqualToString:@"gif"] || [ext isEqualToString:@"bmp"] ||
            [ext isEqualToString:@"heic"] || [ext isEqualToString:@"heif"] ||
            [ext isEqualToString:@"tif"] || [ext isEqualToString:@"tiff"]) {
            NSData *fileData = [NSData dataWithContentsOfURL:urls[0]
                                                     options:NSDataReadingMappedIfSafe
                                                       error:nil];
            if (fileData != nil && fileData.length > 0 && fileData.length <= 16 * 1024 * 1024) {
                NSData *pngData = nil;
                if ([ext isEqualToString:@"png"]) {
                    pngData = fileData;
                } else {
                    NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:fileData];
                    if (rep != nil && rep.pixelsWide > 0 && rep.pixelsHigh > 0 &&
                        (uint64_t)rep.pixelsWide * (uint64_t)rep.pixelsHigh <= 16777216ULL) {
                        pngData = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                    }
                }
                if (pngData != nil && pngData.length > 0) {
                    [pb addTypes:@[NSPasteboardTypePNG] owner:nil];
                    [pb setData:pngData forType:NSPasteboardTypePNG];
                }
            }
        }
    }
    return 1;
}

static uint8_t * _Nullable keyline_pb_read_raw_video(
    NSPasteboard *pb,
    size_t max_bytes,
    size_t *out_len,
    char *out_ext,
    size_t out_ext_cap
) {
    if (out_len != NULL) {
        *out_len = 0;
    }
    if (out_ext != NULL && out_ext_cap > 0) {
        out_ext[0] = '\0';
    }
    if (pb == nil || out_len == NULL || out_ext == NULL || out_ext_cap < 8) {
        return NULL;
    }
    if (keyline_pb_is_concealed(pb)) {
        return NULL;
    }
    NSArray<NSPasteboardType> *types = pb.types;
    if (types == nil) {
        return NULL;
    }
    struct {
        NSString *uti;
        const char *ext;
    } candidates[] = {
        { @"public.mpeg-4", "mp4" },
        { @"com.apple.quicktime-movie", "mov" },
        { @"org.webmproject.webm", "webm" },
        { @"public.m4v", "m4v" },
    };
    for (size_t i = 0; i < sizeof(candidates) / sizeof(candidates[0]); i++) {
        if (![types containsObject:candidates[i].uti]) {
            continue;
        }
        NSData *data = [pb dataForType:candidates[i].uti];
        if (data == nil || data.length == 0 || data.length > max_bytes) {
            continue;
        }
        uint8_t *buf = (uint8_t *)malloc(data.length);
        if (buf == NULL) {
            return NULL;
        }
        memcpy(buf, data.bytes, data.length);
        *out_len = data.length;
        strlcpy(out_ext, candidates[i].ext, out_ext_cap);
        return buf;
    }
    return NULL;
}

char * _Nullable keyline_clipboard_read_file_paths_json(void) {
    @autoreleasepool {
        return keyline_pb_read_file_paths_json([NSPasteboard generalPasteboard]);
    }
}

int keyline_clipboard_write_file_paths(
    const char * const *paths,
    int count,
    int include_image_bitmap
) {
    @autoreleasepool {
        return keyline_pb_write_file_paths(
            [NSPasteboard generalPasteboard],
            paths,
            count,
            include_image_bitmap
        );
    }
}

uint8_t * _Nullable keyline_clipboard_read_raw_video(
    size_t max_bytes,
    size_t *out_len,
    char *out_ext,
    size_t out_ext_cap
) {
    @autoreleasepool {
        return keyline_pb_read_raw_video(
            [NSPasteboard generalPasteboard],
            max_bytes,
            out_len,
            out_ext,
            out_ext_cap
        );
    }
}

char * _Nullable keyline_clipboard_test_roundtrip_file_paths(
    const char * const *paths,
    int count,
    int include_image_bitmap,
    int *out_has_png
) {
    @autoreleasepool {
        if (out_has_png != NULL) {
            *out_has_png = 0;
        }
        NSPasteboard *pb = [NSPasteboard pasteboardWithUniqueName];
        if (pb == nil) {
            return NULL;
        }
        char *result = NULL;
        if (keyline_pb_write_file_paths(pb, paths, count, include_image_bitmap)) {
            if (out_has_png != NULL) {
                NSData *png = [pb dataForType:NSPasteboardTypePNG];
                *out_has_png = (png != nil && png.length > 0) ? 1 : 0;
            }
            result = keyline_pb_read_file_paths_json(pb);
        }
        [pb releaseGlobally];
        return result;
    }
}

uint8_t * _Nullable keyline_clipboard_test_roundtrip_raw_video(
    const uint8_t *bytes,
    size_t len,
    const char *uti_cstr,
    size_t max_bytes,
    size_t *out_len,
    char *out_ext,
    size_t out_ext_cap
) {
    @autoreleasepool {
        NSPasteboard *pb = [NSPasteboard pasteboardWithUniqueName];
        if (pb == nil) {
            return NULL;
        }
        uint8_t *result = NULL;
        if (bytes != NULL && len > 0 && uti_cstr != NULL) {
            NSString *uti = [NSString stringWithUTF8String:uti_cstr];
            NSData *data = [NSData dataWithBytes:bytes length:len];
            [pb clearContents];
            [pb declareTypes:@[uti] owner:nil];
            [pb setData:data forType:uti];
            result = keyline_pb_read_raw_video(pb, max_bytes, out_len, out_ext, out_ext_cap);
        }
        [pb releaseGlobally];
        return result;
    }
}

void keyline_clipboard_free_string(char * _Nullable ptr) {
    free(ptr);
}

void keyline_clipboard_free_bytes(uint8_t * _Nullable ptr) {
    free(ptr);
}
