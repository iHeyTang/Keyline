#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <dispatch/dispatch.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>

static char * _Nullable keyline_dup_utf8(NSString * _Nullable text) {
    if (text == nil) {
        return NULL;
    }
    const char *utf8 = [text UTF8String];
    if (utf8 == NULL) {
        return NULL;
    }
    size_t len = strlen(utf8);
    char *buf = (char *)malloc(len + 1);
    if (buf == NULL) {
        return NULL;
    }
    memcpy(buf, utf8, len + 1);
    return buf;
}

static BOOL keyline_is_excluded_app_path(NSString *path) {
    if (path.length == 0) {
        return YES;
    }
    NSString *lower = [path lowercaseString];
    if (![lower hasSuffix:@".app"]) {
        return YES;
    }
    static NSArray<NSString *> *excludedFragments = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        excludedFragments = @[
            @"/.cache/",
            @"/library/caches/",
            @"/.trash/",
            @"/private/var/folders/",
            @"/var/folders/",
            @"/private/tmp/",
            @"/tmp/",
            @".backup.app",
            @"/contents/helpers/",
            @"/contents/xpcservices/",
            @"/contents/plugins/",
            @"/contents/library/",
            @"/contents/frameworks/",
        ];
    });
    for (NSString *frag in excludedFragments) {
        if ([lower rangeOfString:frag].location != NSNotFound) {
            return YES;
        }
    }
    return NO;
}

static int keyline_app_path_tier(NSString *path, NSString * _Nullable homeAppsPrefix) {
    if ([path hasPrefix:@"/Applications/"] &&
        [path rangeOfString:@".app/Contents/" options:NSCaseInsensitiveSearch].location == NSNotFound) {
        return 0;
    }
    if ([path hasPrefix:@"/System/Applications/"] &&
        ![path hasPrefix:@"/System/Applications/Utilities/"] &&
        [path rangeOfString:@".app/Contents/" options:NSCaseInsensitiveSearch].location == NSNotFound) {
        return 0;
    }
    if ([path hasPrefix:@"/System/Volumes/Preboot/Cryptexes/App/System/Applications/"]) {
        return 0;
    }
    if (homeAppsPrefix.length > 0 && [path hasPrefix:homeAppsPrefix] &&
        [path rangeOfString:@".app/Contents/" options:NSCaseInsensitiveSearch].location == NSNotFound) {
        return 1;
    }
    if ([path hasPrefix:@"/System/Applications/Utilities/"] ||
        [path hasPrefix:@"/System/Library/CoreServices/"]) {
        return 1;
    }
    return 2;
}

static NSString *keyline_clean_display_name(NSString *appPath, NSBundle * _Nullable bundle) {
    NSString *display = [[NSFileManager defaultManager] displayNameAtPath:appPath];
    if (display.length == 0 && bundle != nil) {
        id localized = bundle.localizedInfoDictionary[@"CFBundleDisplayName"]
            ?: bundle.localizedInfoDictionary[@"CFBundleName"]
            ?: bundle.infoDictionary[@"CFBundleDisplayName"]
            ?: bundle.infoDictionary[@"CFBundleName"];
        if ([localized isKindOfClass:[NSString class]]) {
            display = (NSString *)localized;
        }
    }
    if (display.length == 0) {
        display = [appPath lastPathComponent];
    }
    if ([[display lowercaseString] hasSuffix:@".app"] && display.length > 4) {
        display = [display substringToIndex:display.length - 4];
    }
    return display ?: @"";
}

char * _Nullable keyline_list_open_apps_json(
    const char * _Nullable file_path,
    const char * _Nullable file_name,
    const char * _Nullable mime_type
) {
    @autoreleasepool {
        NSWorkspace *ws = [NSWorkspace sharedWorkspace];
        NSFileManager *fm = [NSFileManager defaultManager];

        NSURL *defaultURL = nil;
        NSArray<NSURL *> *allURLs = nil;

        NSString *pathStr = (file_path != NULL && file_path[0] != '\0')
            ? [NSString stringWithUTF8String:file_path]
            : nil;
        NSString *nameStr = (file_name != NULL && file_name[0] != '\0')
            ? [NSString stringWithUTF8String:file_name]
            : nil;
        NSString *mimeStr = (mime_type != NULL && mime_type[0] != '\0')
            ? [NSString stringWithUTF8String:mime_type]
            : nil;

        if (pathStr.length > 0) {
            BOOL isDir = NO;
            BOOL exists = [fm fileExistsAtPath:pathStr isDirectory:&isDir];
            if (exists && !isDir && pathStr.pathExtension.length > 0) {
                NSURL *fileURL = [NSURL fileURLWithPath:pathStr];
                if (fileURL != nil) {
                    defaultURL = [ws URLForApplicationToOpenURL:fileURL];
                    allURLs = [ws URLsForApplicationsToOpenURL:fileURL];
                }
            }
        }

        if (allURLs.count == 0) {
            NSString *ext = nameStr.pathExtension.lowercaseString;
            if (ext.length == 0 && pathStr.length > 0) {
                ext = pathStr.pathExtension.lowercaseString;
            }
            UTType *contentType = nil;
            UTType *byExt = ext.length > 0 ? [UTType typeWithFilenameExtension:ext] : nil;
            if (byExt != nil && !byExt.dynamic) {
                contentType = byExt;
            } else if (mimeStr.length > 0) {
                NSString *cleanMime = [[[mimeStr componentsSeparatedByString:@";"] firstObject]
                    stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
                if (cleanMime.length > 0 &&
                    ![cleanMime.lowercaseString isEqualToString:@"application/octet-stream"]) {
                    contentType = [UTType typeWithMIMEType:cleanMime];
                }
            }
            if (contentType == nil) {
                contentType = byExt;
            }
            if (contentType != nil) {
                if (defaultURL == nil) {
                    defaultURL = [ws URLForApplicationToOpenContentType:contentType];
                }
                allURLs = [ws URLsForApplicationsToOpenContentType:contentType];
            }
        }

        if (defaultURL == nil && allURLs.count == 0) {
            return keyline_dup_utf8(@"[]");
        }

        NSString *selfBundleId = [[NSBundle mainBundle] bundleIdentifier].lowercaseString;
        NSString *homeDir = NSHomeDirectory();
        NSString *homeAppsPrefix = homeDir.length > 0
            ? [[homeDir stringByAppendingPathComponent:@"Applications"] stringByAppendingString:@"/"]
            : nil;

        NSMutableArray<NSURL *> *orderedCandidates = [NSMutableArray array];
        if (defaultURL != nil) {
            [orderedCandidates addObject:defaultURL];
        }
        if (allURLs != nil) {
            [orderedCandidates addObjectsFromArray:allURLs];
        }

        NSString *canonicalDefaultPath = nil;
        NSString *defaultBundleIdLower = nil;
        if (defaultURL != nil) {
            NSURL *resolvedDefault = [defaultURL URLByResolvingSymlinksInPath] ?: defaultURL;
            if (resolvedDefault.isFileURL && resolvedDefault.path.length > 0 &&
                !keyline_is_excluded_app_path(resolvedDefault.path) &&
                [fm fileExistsAtPath:resolvedDefault.path]) {
                canonicalDefaultPath = resolvedDefault.path;
                NSBundle *defBundle = [NSBundle bundleWithPath:canonicalDefaultPath];
                defaultBundleIdLower = defBundle.bundleIdentifier.lowercaseString;
            }
        }

        NSMutableArray<NSMutableDictionary *> *entries = [NSMutableArray array];
        NSMutableDictionary<NSString *, NSNumber *> *keyToIndex = [NSMutableDictionary dictionary];
        NSMutableDictionary<NSString *, NSNumber *> *keyToTier = [NSMutableDictionary dictionary];

        const NSUInteger kMaxApps = 12;

        for (NSURL *candidate in orderedCandidates) {
            if (!candidate.isFileURL) {
                continue;
            }
            NSURL *resolved = [candidate URLByResolvingSymlinksInPath] ?: candidate;
            NSString *appPath = resolved.path;
            if (appPath.length == 0 || keyline_is_excluded_app_path(appPath)) {
                continue;
            }
            if (![fm fileExistsAtPath:appPath]) {
                continue;
            }

            NSBundle *bundle = [NSBundle bundleWithPath:appPath];
            NSString *bundleId = bundle.bundleIdentifier;
            NSString *bundleIdLower = bundleId.lowercaseString;
            if (bundleIdLower.length > 0) {
                if ([bundleIdLower isEqualToString:@"dev.keyline.launcher"] ||
                    [bundleIdLower isEqualToString:@"dev.keyline.launcher.dev"] ||
                    (selfBundleId.length > 0 && [bundleIdLower isEqualToString:selfBundleId])) {
                    continue;
                }
            }

            NSString *name = keyline_clean_display_name(appPath, bundle);
            if (name.length == 0) {
                continue;
            }

            int tier = keyline_app_path_tier(appPath, homeAppsPrefix);
            BOOL isDefault = (canonicalDefaultPath != nil && [appPath isEqualToString:canonicalDefaultPath])
                || (defaultBundleIdLower.length > 0 && bundleIdLower.length > 0 &&
                    [bundleIdLower isEqualToString:defaultBundleIdLower]);

            NSString *dedupeKey = bundleIdLower.length > 0
                ? [@"bid:" stringByAppendingString:bundleIdLower]
                : [@"path:" stringByAppendingString:appPath.lowercaseString];

            NSNumber *existingIdx = keyToIndex[dedupeKey];
            if (existingIdx != nil) {
                int existingTier = [keyToTier[dedupeKey] intValue];
                if (tier < existingTier) {
                    NSMutableDictionary *existing = entries[existingIdx.unsignedIntegerValue];
                    existing[@"id"] = appPath;
                    existing[@"name"] = name;
                    existing[@"_tier"] = @(tier);
                    if (isDefault) {
                        existing[@"isDefault"] = @YES;
                    }
                    keyToTier[dedupeKey] = @(tier);
                } else if (isDefault) {
                    entries[existingIdx.unsignedIntegerValue][@"isDefault"] = @YES;
                }
                continue;
            }

            NSMutableDictionary *item = [NSMutableDictionary dictionaryWithDictionary:@{
                @"id": appPath,
                @"name": name,
                @"isDefault": @(isDefault),
                @"_tier": @(tier),
                @"_order": @(entries.count),
            }];
            if (bundleId.length > 0) {
                item[@"bundleId"] = bundleId;
            }
            keyToIndex[dedupeKey] = @(entries.count);
            keyToTier[dedupeKey] = @(tier);
            [entries addObject:item];
        }

        // Sort by (isDefault DESC, tier ASC, original LaunchServices order ASC) BEFORE truncating.
        [entries sortUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
            BOOL defA = [a[@"isDefault"] boolValue];
            BOOL defB = [b[@"isDefault"] boolValue];
            if (defA != defB) {
                return defA ? NSOrderedAscending : NSOrderedDescending;
            }
            int tierA = [a[@"_tier"] intValue];
            int tierB = [b[@"_tier"] intValue];
            if (tierA != tierB) {
                return tierA < tierB ? NSOrderedAscending : NSOrderedDescending;
            }
            NSUInteger ordA = [a[@"_order"] unsignedIntegerValue];
            NSUInteger ordB = [b[@"_order"] unsignedIntegerValue];
            if (ordA != ordB) {
                return ordA < ordB ? NSOrderedAscending : NSOrderedDescending;
            }
            return NSOrderedSame;
        }];

        if (entries.count > kMaxApps) {
            [entries removeObjectsInRange:NSMakeRange(kMaxApps, entries.count - kMaxApps)];
        }
        for (NSMutableDictionary *item in entries) {
            [item removeObjectForKey:@"_tier"];
            [item removeObjectForKey:@"_order"];
        }

        NSData *jsonData = [NSJSONSerialization dataWithJSONObject:entries options:0 error:nil];
        if (jsonData == nil || jsonData.length == 0) {
            return keyline_dup_utf8(@"[]");
        }
        char *buf = (char *)malloc(jsonData.length + 1);
        if (buf == NULL) {
            return NULL;
        }
        memcpy(buf, jsonData.bytes, jsonData.length);
        buf[jsonData.length] = '\0';
        return buf;
    }
}

int keyline_open_file_with_app(
    const char *file_path,
    const char *app_path,
    char * _Nullable * _Nullable error_out
) {
    @autoreleasepool {
        if (error_out != NULL) {
            *error_out = NULL;
        }
        if (file_path == NULL || file_path[0] == '\0' || app_path == NULL || app_path[0] == '\0') {
            if (error_out != NULL) {
                *error_out = keyline_dup_utf8(@"Invalid file or application path.");
            }
            return 0;
        }
        NSString *fileStr = [NSString stringWithUTF8String:file_path];
        NSString *appStr = [NSString stringWithUTF8String:app_path];
        if (fileStr.length == 0 || appStr.length == 0) {
            if (error_out != NULL) {
                *error_out = keyline_dup_utf8(@"Invalid UTF-8 file or application path.");
            }
            return 0;
        }
        NSFileManager *fm = [NSFileManager defaultManager];
        if (![fm fileExistsAtPath:fileStr] || ![fm fileExistsAtPath:appStr]) {
            if (error_out != NULL) {
                *error_out = keyline_dup_utf8(@"Target file or application does not exist.");
            }
            return 0;
        }

        NSURL *fileURL = [NSURL fileURLWithPath:fileStr];
        NSURL *appURL = [NSURL fileURLWithPath:appStr];
        NSWorkspaceOpenConfiguration *config = [NSWorkspaceOpenConfiguration configuration];
        config.activates = YES;

        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block BOOL didFail = NO;
        __block NSString *failureReason = nil;

        [[NSWorkspace sharedWorkspace] openURLs:@[fileURL]
                           withApplicationAtURL:appURL
                                  configuration:config
                              completionHandler:^(NSRunningApplication * _Nullable app, NSError * _Nullable error) {
            (void)app;
            if (error != nil) {
                didFail = YES;
                failureReason = error.localizedDescription ?: @"Launch failed";
            }
            dispatch_semaphore_signal(sem);
        }];

        // Wait briefly for immediate launch errors without blocking indefinitely on slow cold starts.
        long waited = dispatch_semaphore_wait(
            sem,
            dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC))
        );
        if (waited == 0 && didFail) {
            if (error_out != NULL && failureReason != nil) {
                *error_out = keyline_dup_utf8(failureReason);
            }
            return 0;
        }
        return 1;
    }
}

void keyline_open_with_free_string(char * _Nullable ptr) {
    if (ptr != NULL) {
        free(ptr);
    }
}
