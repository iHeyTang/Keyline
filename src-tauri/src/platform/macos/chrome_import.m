#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <WebKit/WebKit.h>
#import <CommonCrypto/CommonCrypto.h>
#import <CommonCrypto/CommonKeyDerivation.h>
#import <sqlite3.h>
#import <stddef.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>
#include <stdbool.h>

extern bool keyline_is_english(void);
#define KL_TR(zh, en) (keyline_is_english() ? (en) : (zh))

typedef void (*KeylineCookieImportCallback)(
    void *ctx,
    const char *result_json_utf8,
    const char *error_utf8
);

void keyline_chrome_free_string(char *ptr) {
    if (ptr != NULL) {
        free(ptr);
    }
}

void keyline_chrome_free_bytes(uint8_t *ptr) {
    if (ptr != NULL) {
        free(ptr);
    }
}

static char *keyline_strdup_nsstring(NSString * _Nullable str) {
    if (str == nil) {
        return NULL;
    }
    const char *utf8 = str.UTF8String;
    if (utf8 == NULL) {
        return NULL;
    }
    return strdup(utf8);
}

static void keyline_set_error(char **out_error, NSString *message) {
    if (out_error != NULL) {
        *out_error = keyline_strdup_nsstring(message ?: @"Unknown error");
    }
}

static int keyline_open_sqlite_copy(const char *db_path_utf8, sqlite3 **out_db, char **out_error) {
    if (db_path_utf8 == NULL || out_db == NULL) {
        keyline_set_error(out_error, @"SQLite path is null");
        return -1;
    }
    sqlite3 *db = NULL;
    // Open the private temp copy read-write so WAL replay works even when Chrome left a -wal file.
    int rc = sqlite3_open_v2(db_path_utf8, &db, SQLITE_OPEN_READWRITE, NULL);
    if (rc != SQLITE_OK) {
        if (db != NULL) {
            sqlite3_close(db);
            db = NULL;
        }
        rc = sqlite3_open_v2(db_path_utf8, &db, SQLITE_OPEN_READONLY, NULL);
    }
    if (rc != SQLITE_OK || db == NULL) {
        NSString *msg = db != NULL
            ? (keyline_is_english()
                ? [NSString stringWithFormat:@"Failed to open SQLite database: %s", sqlite3_errmsg(db)]
                : [NSString stringWithFormat:@"无法打开 SQLite 数据库：%s", sqlite3_errmsg(db)])
            : KL_TR(@"无法打开 SQLite 数据库", @"Failed to open SQLite database");
        if (db != NULL) {
            sqlite3_close(db);
        }
        keyline_set_error(out_error, msg);
        return -1;
    }
    sqlite3_busy_timeout(db, 2000);
    *out_db = db;
    return 0;
}

static NSString *keyline_col_string(sqlite3_stmt *stmt, int col) {
    const unsigned char *text = sqlite3_column_text(stmt, col);
    if (text == NULL) {
        return @"";
    }
    int len = sqlite3_column_bytes(stmt, col);
    if (len <= 0) {
        return @"";
    }
    NSString *s = [[NSString alloc] initWithBytes:text length:(NSUInteger)len encoding:NSUTF8StringEncoding];
    return s ?: @"";
}

static int keyline_serialize_json_out(id obj, char **out_json, char **out_error) {
    NSError *err = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:&err];
    if (data == nil || err != nil) {
        keyline_set_error(out_error, err.localizedDescription ?: KL_TR(@"JSON 序列化失败", @"JSON serialization failed"));
        return -1;
    }
    NSString *str = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (str == nil) {
        keyline_set_error(out_error, KL_TR(@"UTF-8 编码失败", @"UTF-8 encoding failed"));
        return -1;
    }
    if (out_json != NULL) {
        *out_json = keyline_strdup_nsstring(str);
    }
    return 0;
}

int keyline_chrome_read_history_json(
    const char *db_path_utf8,
    int limit,
    char **out_json,
    char **out_error
) {
    @autoreleasepool {
        sqlite3 *db = NULL;
        if (keyline_open_sqlite_copy(db_path_utf8, &db, out_error) != 0) {
            return -1;
        }
        int safeLimit = limit > 0 ? limit : 2000;
        const char *sql =
            "SELECT url, title, visit_count, last_visit_time "
            "FROM urls "
            "WHERE hidden = 0 AND (url LIKE 'http://%' OR url LIKE 'https://%') "
            "ORDER BY last_visit_time DESC "
            "LIMIT ?1;";

        sqlite3_stmt *stmt = NULL;
        int rc = sqlite3_prepare_v2(db, sql, -1, &stmt, NULL);
        if (rc != SQLITE_OK) {
            NSString *errMsg = keyline_is_english()
                ? [NSString stringWithFormat:@"Failed to read history: %s", sqlite3_errmsg(db)]
                : [NSString stringWithFormat:@"读取历史记录失败：%s", sqlite3_errmsg(db)];
            keyline_set_error(out_error, errMsg);
            sqlite3_close(db);
            return -1;
        }
        sqlite3_bind_int(stmt, 1, safeLimit);

        NSMutableArray<NSDictionary *> *rows = [NSMutableArray array];
        while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
            NSString *url = keyline_col_string(stmt, 0);
            if (url.length == 0) {
                continue;
            }
            NSString *title = keyline_col_string(stmt, 1);
            int64_t visitCount = sqlite3_column_int64(stmt, 2);
            int64_t lastVisitUtc = sqlite3_column_int64(stmt, 3);
            [rows addObject:@{
                @"url": url,
                @"title": title,
                @"visitCount": @(visitCount),
                @"lastVisitUtc": @(lastVisitUtc),
            }];
        }
        sqlite3_finalize(stmt);
        sqlite3_close(db);

        return keyline_serialize_json_out(rows, out_json, out_error);
    }
}

int keyline_chrome_read_top_sites_json(
    const char *db_path_utf8,
    int limit,
    char **out_json,
    char **out_error
) {
    @autoreleasepool {
        sqlite3 *db = NULL;
        if (keyline_open_sqlite_copy(db_path_utf8, &db, out_error) != 0) {
            return -1;
        }
        int safeLimit = limit > 0 ? limit : 24;
        const char *sql =
            "SELECT url, title, url_rank "
            "FROM top_sites "
            "WHERE (url LIKE 'http://%' OR url LIKE 'https://%') "
            "ORDER BY url_rank ASC "
            "LIMIT ?1;";

        sqlite3_stmt *stmt = NULL;
        int rc = sqlite3_prepare_v2(db, sql, -1, &stmt, NULL);
        if (rc != SQLITE_OK) {
            NSString *errMsg = keyline_is_english()
                ? [NSString stringWithFormat:@"Failed to read top sites: %s", sqlite3_errmsg(db)]
                : [NSString stringWithFormat:@"读取常用网站失败：%s", sqlite3_errmsg(db)];
            keyline_set_error(out_error, errMsg);
            sqlite3_close(db);
            return -1;
        }
        sqlite3_bind_int(stmt, 1, safeLimit);

        NSMutableArray<NSDictionary *> *rows = [NSMutableArray array];
        while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
            NSString *url = keyline_col_string(stmt, 0);
            if (url.length == 0) {
                continue;
            }
            NSString *title = keyline_col_string(stmt, 1);
            int64_t rank = sqlite3_column_int64(stmt, 2);
            [rows addObject:@{
                @"url": url,
                @"title": title,
                @"rank": @(rank),
            }];
        }
        sqlite3_finalize(stmt);
        sqlite3_close(db);

        return keyline_serialize_json_out(rows, out_json, out_error);
    }
}

static NSString * _Nullable keyline_extract_favicon_row(
    sqlite3_stmt *stmt,
    NSMutableDictionary<NSString *, NSString *> *iconsById
) {
    if (sqlite3_step(stmt) != SQLITE_ROW) {
        return nil;
    }
    int64_t iconId = sqlite3_column_int64(stmt, 0);
    const void *blobPtr = sqlite3_column_blob(stmt, 1);
    int blobLen = sqlite3_column_bytes(stmt, 1);
    if (blobPtr == NULL || blobLen <= 0 || blobLen > 524288) {
        return nil;
    }
    NSString *key = [NSString stringWithFormat:@"%lld", (long long)iconId];
    if (iconsById[key] == nil) {
        NSData *data = [NSData dataWithBytes:blobPtr length:(NSUInteger)blobLen];
        NSString *b64 = [data base64EncodedStringWithOptions:0];
        if (b64.length == 0) {
            return nil;
        }
        iconsById[key] = b64;
    }
    return key;
}

int keyline_chrome_read_favicons_json(
    const char *db_path_utf8,
    const char *targets_json_utf8,
    char **out_json,
    char **out_error
) {
    @autoreleasepool {
        if (targets_json_utf8 == NULL) {
            keyline_set_error(out_error, @"Favicon targets JSON is null");
            return -1;
        }
        NSData *targetsData = [NSData dataWithBytes:targets_json_utf8 length:strlen(targets_json_utf8)];
        id parsedTargets = [NSJSONSerialization JSONObjectWithData:targetsData options:0 error:nil];
        if (![parsedTargets isKindOfClass:[NSArray class]]) {
            keyline_set_error(out_error, @"Favicon targets JSON must be an array");
            return -1;
        }
        NSArray *targets = (NSArray *)parsedTargets;
        if (targets.count == 0) {
            return keyline_serialize_json_out(@{ @"icons": @{}, @"matches": @[] }, out_json, out_error);
        }

        sqlite3 *db = NULL;
        if (keyline_open_sqlite_copy(db_path_utf8, &db, out_error) != 0) {
            return -1;
        }

        BOOL hasIconType = NO;
        {
            sqlite3_stmt *colStmt = NULL;
            if (sqlite3_prepare_v2(db, "PRAGMA table_info(favicons);", -1, &colStmt, NULL) == SQLITE_OK) {
                while (sqlite3_step(colStmt) == SQLITE_ROW) {
                    NSString *colName = keyline_col_string(colStmt, 1).lowercaseString;
                    if ([colName isEqualToString:@"icon_type"]) {
                        hasIconType = YES;
                        break;
                    }
                }
                sqlite3_finalize(colStmt);
            }
        }

        NSString *iconTypeOrder = hasIconType
            ? @"CASE WHEN f.icon_type = 1 THEN 0 ELSE 1 END ASC,"
            : @"";

        NSString *exactSql = [NSString stringWithFormat:
            @"SELECT f.id, b.image_data "
            @"FROM icon_mapping m "
            @"JOIN favicons f ON m.icon_id = f.id "
            @"JOIN favicon_bitmaps b ON f.id = b.icon_id "
            @"WHERE m.page_url IN (?1, ?2, ?3, ?4) "
            @"AND b.image_data IS NOT NULL AND length(b.image_data) > 0 "
            @"ORDER BY %@ "
            @"CASE WHEN b.width BETWEEN 32 AND 64 THEN 0 WHEN b.width > 64 THEN 1 WHEN b.width >= 16 THEN 2 ELSE 3 END ASC, "
            @"b.width DESC, b.last_updated DESC "
            @"LIMIT 1;",
            iconTypeOrder
        ];

        NSString *mappingPrefixSql = [NSString stringWithFormat:
            @"SELECT f.id, b.image_data "
            @"FROM (SELECT icon_id FROM icon_mapping WHERE page_url >= ?1 AND page_url < ?2 LIMIT 48) m "
            @"JOIN favicons f ON m.icon_id = f.id "
            @"JOIN favicon_bitmaps b ON f.id = b.icon_id "
            @"WHERE b.image_data IS NOT NULL AND length(b.image_data) > 0 "
            @"ORDER BY %@ "
            @"CASE WHEN b.width BETWEEN 32 AND 64 THEN 0 WHEN b.width > 64 THEN 1 WHEN b.width >= 16 THEN 2 ELSE 3 END ASC, "
            @"b.width DESC, b.last_updated DESC "
            @"LIMIT 1;",
            iconTypeOrder
        ];

        NSString *faviconUrlPrefixSql = [NSString stringWithFormat:
            @"SELECT f.id, b.image_data "
            @"FROM (SELECT id%@ FROM favicons WHERE url >= ?1 AND url < ?2 LIMIT 24) f "
            @"JOIN favicon_bitmaps b ON f.id = b.icon_id "
            @"WHERE b.image_data IS NOT NULL AND length(b.image_data) > 0 "
            @"ORDER BY %@ "
            @"CASE WHEN b.width BETWEEN 32 AND 64 THEN 0 WHEN b.width > 64 THEN 1 WHEN b.width >= 16 THEN 2 ELSE 3 END ASC, "
            @"b.width DESC, b.last_updated DESC "
            @"LIMIT 1;",
            hasIconType ? @", icon_type" : @"",
            iconTypeOrder
        ];

        sqlite3_stmt *exactStmt = NULL;
        sqlite3_stmt *mappingPrefixStmt = NULL;
        sqlite3_stmt *faviconPrefixStmt = NULL;

        if (sqlite3_prepare_v2(db, exactSql.UTF8String, -1, &exactStmt, NULL) != SQLITE_OK
            || sqlite3_prepare_v2(db, mappingPrefixSql.UTF8String, -1, &mappingPrefixStmt, NULL) != SQLITE_OK
            || sqlite3_prepare_v2(db, faviconUrlPrefixSql.UTF8String, -1, &faviconPrefixStmt, NULL) != SQLITE_OK) {
            NSString *msg = keyline_is_english()
                ? [NSString stringWithFormat:@"Failed to read Favicons database: %s", sqlite3_errmsg(db)]
                : [NSString stringWithFormat:@"读取 Favicons 数据库失败：%s", sqlite3_errmsg(db)];
            if (exactStmt != NULL) sqlite3_finalize(exactStmt);
            if (mappingPrefixStmt != NULL) sqlite3_finalize(mappingPrefixStmt);
            if (faviconPrefixStmt != NULL) sqlite3_finalize(faviconPrefixStmt);
            sqlite3_close(db);
            keyline_set_error(out_error, msg);
            return -1;
        }

        NSMutableDictionary<NSString *, NSString *> *iconsById = [NSMutableDictionary dictionary];
        NSMutableDictionary<NSString *, id> *originCache = [NSMutableDictionary dictionary];
        NSMutableArray<NSDictionary *> *matches = [NSMutableArray array];

        for (id obj in targets) {
            if (![obj isKindOfClass:[NSDictionary class]]) {
                continue;
            }
            NSDictionary *entry = (NSDictionary *)obj;
            NSString *rawUrl = [entry[@"url"] isKindOfClass:[NSString class]] ? entry[@"url"] : @"";
            NSString *canonicalUrl = [entry[@"canonicalUrl"] isKindOfClass:[NSString class]] ? entry[@"canonicalUrl"] : @"";
            NSString *origin = [entry[@"origin"] isKindOfClass:[NSString class]] ? entry[@"origin"] : @"";
            NSArray *originVariants = [entry[@"originVariants"] isKindOfClass:[NSArray class]] ? entry[@"originVariants"] : @[];
            if (canonicalUrl.length == 0 || origin.length == 0) {
                continue;
            }

            // 1. Exact page_url match (try raw, canonical, with/without trailing slash).
            NSString *withSlash = [canonicalUrl hasSuffix:@"/"] ? canonicalUrl : [canonicalUrl stringByAppendingString:@"/"];
            NSString *withoutSlash = ([canonicalUrl hasSuffix:@"/"] && canonicalUrl.length > 1)
                ? [canonicalUrl substringToIndex:canonicalUrl.length - 1]
                : canonicalUrl;

            sqlite3_reset(exactStmt);
            sqlite3_clear_bindings(exactStmt);
            sqlite3_bind_text(exactStmt, 1, rawUrl.UTF8String, -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(exactStmt, 2, canonicalUrl.UTF8String, -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(exactStmt, 3, withSlash.UTF8String, -1, SQLITE_TRANSIENT);
            sqlite3_bind_text(exactStmt, 4, withoutSlash.UTF8String, -1, SQLITE_TRANSIENT);

            NSString *matchedIconId = keyline_extract_favicon_row(exactStmt, iconsById);
            if (matchedIconId != nil) {
                [matches addObject:@{
                    @"canonicalUrl": canonicalUrl,
                    @"origin": origin,
                    @"iconId": matchedIconId,
                    @"exact": @YES,
                }];
                continue;
            }

            // 2. Origin-level lookup (cached across targets sharing the same origin).
            id cachedOrigin = originCache[origin];
            if (cachedOrigin != nil) {
                if ([cachedOrigin isKindOfClass:[NSString class]]) {
                    [matches addObject:@{
                        @"canonicalUrl": canonicalUrl,
                        @"origin": origin,
                        @"iconId": cachedOrigin,
                        @"exact": @NO,
                    }];
                }
                continue;
            }

            NSString *originMatchedId = nil;
            for (id variantObj in originVariants) {
                if (![variantObj isKindOfClass:[NSString class]]) {
                    continue;
                }
                NSString *variant = (NSString *)variantObj;
                if (variant.length == 0) {
                    continue;
                }
                NSString *rootSlash = [variant stringByAppendingString:@"/"];
                NSString *upperBound = [variant stringByAppendingString:@"0"];

                // 2a. Exact root page_url first.
                sqlite3_reset(exactStmt);
                sqlite3_clear_bindings(exactStmt);
                sqlite3_bind_text(exactStmt, 1, rootSlash.UTF8String, -1, SQLITE_TRANSIENT);
                sqlite3_bind_text(exactStmt, 2, variant.UTF8String, -1, SQLITE_TRANSIENT);
                sqlite3_bind_text(exactStmt, 3, rootSlash.UTF8String, -1, SQLITE_TRANSIENT);
                sqlite3_bind_text(exactStmt, 4, variant.UTF8String, -1, SQLITE_TRANSIENT);
                originMatchedId = keyline_extract_favicon_row(exactStmt, iconsById);
                if (originMatchedId != nil) {
                    break;
                }

                // 2b. Indexed prefix scan in icon_mapping.
                sqlite3_reset(mappingPrefixStmt);
                sqlite3_clear_bindings(mappingPrefixStmt);
                sqlite3_bind_text(mappingPrefixStmt, 1, rootSlash.UTF8String, -1, SQLITE_TRANSIENT);
                sqlite3_bind_text(mappingPrefixStmt, 2, upperBound.UTF8String, -1, SQLITE_TRANSIENT);
                originMatchedId = keyline_extract_favicon_row(mappingPrefixStmt, iconsById);
                if (originMatchedId != nil) {
                    break;
                }

                // 2c. Indexed prefix scan in favicons.url.
                sqlite3_reset(faviconPrefixStmt);
                sqlite3_clear_bindings(faviconPrefixStmt);
                sqlite3_bind_text(faviconPrefixStmt, 1, rootSlash.UTF8String, -1, SQLITE_TRANSIENT);
                sqlite3_bind_text(faviconPrefixStmt, 2, upperBound.UTF8String, -1, SQLITE_TRANSIENT);
                originMatchedId = keyline_extract_favicon_row(faviconPrefixStmt, iconsById);
                if (originMatchedId != nil) {
                    break;
                }
            }

            if (originMatchedId != nil) {
                originCache[origin] = originMatchedId;
                [matches addObject:@{
                    @"canonicalUrl": canonicalUrl,
                    @"origin": origin,
                    @"iconId": originMatchedId,
                    @"exact": @NO,
                }];
            } else {
                originCache[origin] = [NSNull null];
            }
        }

        sqlite3_finalize(exactStmt);
        sqlite3_finalize(mappingPrefixStmt);
        sqlite3_finalize(faviconPrefixStmt);
        sqlite3_close(db);

        return keyline_serialize_json_out(@{
            @"icons": iconsById,
            @"matches": matches,
        }, out_json, out_error);
    }
}

int keyline_chrome_read_cookies_json(
    const char *db_path_utf8,
    int limit,
    char **out_json,
    char **out_error
) {
    @autoreleasepool {
        sqlite3 *db = NULL;
        if (keyline_open_sqlite_copy(db_path_utf8, &db, out_error) != 0) {
            return -1;
        }

        // Read schema version from meta table (version >= 24 adds SHA-256(host_key) prefix).
        int64_t dbVersion = 0;
        {
            sqlite3_stmt *metaStmt = NULL;
            if (sqlite3_prepare_v2(db, "SELECT value FROM meta WHERE key = 'version' LIMIT 1;", -1, &metaStmt, NULL) == SQLITE_OK) {
                if (sqlite3_step(metaStmt) == SQLITE_ROW) {
                    dbVersion = sqlite3_column_int64(metaStmt, 0);
                }
                sqlite3_finalize(metaStmt);
            }
        }

        // Check available columns so older/newer Chromium forks all work cleanly.
        BOOL hasSameSite = NO;
        BOOL hasLastAccess = NO;
        {
            sqlite3_stmt *colStmt = NULL;
            if (sqlite3_prepare_v2(db, "PRAGMA table_info(cookies);", -1, &colStmt, NULL) == SQLITE_OK) {
                while (sqlite3_step(colStmt) == SQLITE_ROW) {
                    NSString *colName = keyline_col_string(colStmt, 1).lowercaseString;
                    if ([colName isEqualToString:@"samesite"]) {
                        hasSameSite = YES;
                    } else if ([colName isEqualToString:@"last_access_utc"]) {
                        hasLastAccess = YES;
                    }
                }
                sqlite3_finalize(colStmt);
            }
        }

        int safeLimit = limit > 0 ? limit : 10000;
        NSString *sqlStr = [NSString stringWithFormat:
            @"SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, %@, %@ "
            @"FROM cookies "
            @"%@ "
            @"LIMIT ?1;",
            hasSameSite ? @"samesite" : @"-1",
            hasLastAccess ? @"last_access_utc" : @"0",
            hasLastAccess ? @"ORDER BY last_access_utc DESC" : @""
        ];

        sqlite3_stmt *stmt = NULL;
        int rc = sqlite3_prepare_v2(db, sqlStr.UTF8String, -1, &stmt, NULL);
        if (rc != SQLITE_OK) {
            NSString *errMsg = keyline_is_english()
                ? [NSString stringWithFormat:@"Failed to read cookies: %s", sqlite3_errmsg(db)]
                : [NSString stringWithFormat:@"读取 Cookies 失败：%s", sqlite3_errmsg(db)];
            keyline_set_error(out_error, errMsg);
            sqlite3_close(db);
            return -1;
        }
        sqlite3_bind_int(stmt, 1, safeLimit);

        NSMutableArray<NSDictionary *> *cookies = [NSMutableArray array];
        while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
            NSString *hostKey = keyline_col_string(stmt, 0);
            NSString *name = keyline_col_string(stmt, 1);
            if (hostKey.length == 0 || name.length == 0) {
                continue;
            }
            NSString *plainVal = keyline_col_string(stmt, 2);
            const void *encPtr = sqlite3_column_blob(stmt, 3);
            int encLen = sqlite3_column_bytes(stmt, 3);
            NSString *encB64 = @"";
            if (encPtr != NULL && encLen > 0) {
                NSData *encData = [NSData dataWithBytes:encPtr length:(NSUInteger)encLen];
                encB64 = [encData base64EncodedStringWithOptions:0] ?: @"";
            }
            NSString *path = keyline_col_string(stmt, 4);
            int64_t expiresUtc = sqlite3_column_int64(stmt, 5);
            BOOL isSecure = sqlite3_column_int(stmt, 6) != 0;
            BOOL isHttpOnly = sqlite3_column_int(stmt, 7) != 0;
            int64_t sameSite = sqlite3_column_int64(stmt, 8);
            int64_t lastAccessUtc = sqlite3_column_int64(stmt, 9);

            [cookies addObject:@{
                @"hostKey": hostKey,
                @"name": name,
                @"value": plainVal,
                @"encryptedValueB64": encB64,
                @"path": path.length > 0 ? path : @"/",
                @"expiresUtc": @(expiresUtc),
                @"isSecure": @(isSecure),
                @"isHttpOnly": @(isHttpOnly),
                @"sameSite": @(sameSite),
                @"lastAccessUtc": @(lastAccessUtc),
            }];
        }
        sqlite3_finalize(stmt);
        sqlite3_close(db);

        NSDictionary *result = @{
            @"dbVersion": @(dbVersion),
            @"cookies": cookies,
        };
        return keyline_serialize_json_out(result, out_json, out_error);
    }
}

int keyline_chrome_get_keychain_password(
    const char *service_utf8,
    const char *account_utf8,
    uint8_t **out_bytes,
    size_t *out_len,
    int32_t *out_osstatus
) {
    @autoreleasepool {
        if (service_utf8 == NULL || out_bytes == NULL || out_len == NULL) {
            if (out_osstatus != NULL) *out_osstatus = errSecParam;
            return -1;
        }
        *out_bytes = NULL;
        *out_len = 0;

        NSString *service = [NSString stringWithUTF8String:service_utf8];
        NSString *account = (account_utf8 != NULL && account_utf8[0] != '\0')
            ? [NSString stringWithUTF8String:account_utf8]
            : nil;

        OSStatus status = errSecItemNotFound;
        CFTypeRef result = NULL;

        if (account != nil) {
            NSDictionary *query = @{
                (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
                (__bridge id)kSecAttrService: service,
                (__bridge id)kSecAttrAccount: account,
                (__bridge id)kSecReturnData: @YES,
                (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitOne,
            };
            status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
        }

        if (status == errSecItemNotFound) {
            NSDictionary *fallbackQuery = @{
                (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
                (__bridge id)kSecAttrService: service,
                (__bridge id)kSecReturnData: @YES,
                (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitOne,
            };
            status = SecItemCopyMatching((__bridge CFDictionaryRef)fallbackQuery, &result);
        }

        if (out_osstatus != NULL) {
            *out_osstatus = (int32_t)status;
        }

        if (status != errSecSuccess || result == NULL) {
            if (result != NULL) CFRelease(result);
            return -1;
        }

        NSData *data = (__bridge_transfer NSData *)result;
        if (![data isKindOfClass:[NSData class]] || data.length == 0) {
            if (out_osstatus != NULL) *out_osstatus = errSecItemNotFound;
            return -1;
        }

        uint8_t *buf = (uint8_t *)malloc(data.length);
        if (buf == NULL) {
            if (out_osstatus != NULL) *out_osstatus = errSecAllocate;
            return -1;
        }
        memcpy(buf, data.bytes, data.length);
        *out_bytes = buf;
        *out_len = data.length;
        return 0;
    }
}

int keyline_chrome_derive_aes128_key(
    const uint8_t *password,
    size_t password_len,
    uint8_t out_key[16]
) {
    if (password == NULL || password_len == 0 || out_key == NULL) {
        return -1;
    }
    static const uint8_t kSalt[] = "saltysalt";
    int status = CCKeyDerivationPBKDF(
        kCCPBKDF2,
        (const char *)password,
        password_len,
        kSalt,
        9,
        kCCPRFHmacAlgSHA1,
        1003,
        out_key,
        16
    );
    return status == kCCSuccess ? 0 : -1;
}

int keyline_chrome_decrypt_aes128_cbc(
    const uint8_t key[16],
    const uint8_t *ciphertext,
    size_t ciphertext_len,
    uint8_t **out_plain,
    size_t *out_plain_len
) {
    if (key == NULL || ciphertext == NULL || ciphertext_len == 0 || out_plain == NULL || out_plain_len == NULL) {
        return -1;
    }
    *out_plain = NULL;
    *out_plain_len = 0;

    static const uint8_t kIv[16] = {
        ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ',
        ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' '
    };
    size_t outCap = ciphertext_len + kCCBlockSizeAES128;
    uint8_t *outBuf = (uint8_t *)malloc(outCap);
    if (outBuf == NULL) {
        return -1;
    }

    size_t outLen = 0;
    CCCryptorStatus status = CCCrypt(
        kCCDecrypt,
        kCCAlgorithmAES128,
        kCCOptionPKCS7Padding,
        key,
        kCCKeySizeAES128,
        kIv,
        ciphertext,
        ciphertext_len,
        outBuf,
        outCap,
        &outLen
    );

    if (status != kCCSuccess) {
        free(outBuf);
        return -1;
    }

    *out_plain = outBuf;
    *out_plain_len = outLen;
    return 0;
}

int keyline_chrome_encrypt_aes128_cbc_for_test(
    const uint8_t key[16],
    const uint8_t *plaintext,
    size_t plaintext_len,
    uint8_t **out_cipher,
    size_t *out_cipher_len
) {
    if (key == NULL || plaintext == NULL || out_cipher == NULL || out_cipher_len == NULL) {
        return -1;
    }
    *out_cipher = NULL;
    *out_cipher_len = 0;

    static const uint8_t kIv[16] = {
        ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' ',
        ' ', ' ', ' ', ' ', ' ', ' ', ' ', ' '
    };
    size_t outCap = plaintext_len + kCCBlockSizeAES128;
    uint8_t *outBuf = (uint8_t *)malloc(outCap);
    if (outBuf == NULL) {
        return -1;
    }

    size_t outLen = 0;
    CCCryptorStatus status = CCCrypt(
        kCCEncrypt,
        kCCAlgorithmAES128,
        kCCOptionPKCS7Padding,
        key,
        kCCKeySizeAES128,
        kIv,
        plaintext,
        plaintext_len,
        outBuf,
        outCap,
        &outLen
    );

    if (status != kCCSuccess) {
        free(outBuf);
        return -1;
    }

    *out_cipher = outBuf;
    *out_cipher_len = outLen;
    return 0;
}

static NSHTTPCookie * _Nullable keyline_build_http_cookie(NSDictionary *item) {
    NSString *domain = [item[@"domain"] isKindOfClass:[NSString class]] ? item[@"domain"] : @"";
    NSString *name = [item[@"name"] isKindOfClass:[NSString class]] ? item[@"name"] : @"";
    NSString *value = [item[@"value"] isKindOfClass:[NSString class]] ? item[@"value"] : @"";
    NSString *path = [item[@"path"] isKindOfClass:[NSString class]] ? item[@"path"] : @"/";
    if (domain.length == 0 || name.length == 0) {
        return nil;
    }
    if (path.length == 0) {
        path = @"/";
    }

    BOOL isSecure = [item[@"isSecure"] respondsToSelector:@selector(boolValue)] ? [item[@"isSecure"] boolValue] : NO;
    BOOL isHttpOnly = [item[@"isHttpOnly"] respondsToSelector:@selector(boolValue)] ? [item[@"isHttpOnly"] boolValue] : NO;
    NSString *sameSite = [item[@"sameSite"] isKindOfClass:[NSString class]] ? item[@"sameSite"] : @"";
    NSNumber *expiresNum = [item[@"expiresUnixSec"] isKindOfClass:[NSNumber class]] ? item[@"expiresUnixSec"] : nil;

    NSMutableDictionary<NSHTTPCookiePropertyKey, id> *props = [NSMutableDictionary dictionary];
    props[NSHTTPCookieName] = name;
    props[NSHTTPCookieValue] = value;
    props[NSHTTPCookieDomain] = domain;
    props[NSHTTPCookiePath] = path;
    props[NSHTTPCookieVersion] = @"0";

    if (isSecure) {
        props[NSHTTPCookieSecure] = @"TRUE";
    }
    if (isHttpOnly) {
        props[(NSHTTPCookiePropertyKey)@"HttpOnly"] = @"TRUE";
    }
    if (expiresNum != nil && expiresNum.doubleValue > 0) {
        props[NSHTTPCookieExpires] = [NSDate dateWithTimeIntervalSince1970:expiresNum.doubleValue];
    } else {
        props[NSHTTPCookieDiscard] = @"TRUE";
    }
    if (@available(macOS 10.15, *)) {
        if ([sameSite isEqualToString:@"lax"]) {
            props[NSHTTPCookieSameSitePolicy] = NSHTTPCookieSameSiteLax;
        } else if ([sameSite isEqualToString:@"strict"]) {
            props[NSHTTPCookieSameSitePolicy] = NSHTTPCookieSameSiteStrict;
        }
    }

    NSHTTPCookie *cookie = [NSHTTPCookie cookieWithProperties:props];
    if (cookie == nil && ![domain hasPrefix:@"."]) {
        // Fallback for host-only / IP cookies that prefer OriginURL over Domain
        [props removeObjectForKey:NSHTTPCookieDomain];
        NSString *scheme = isSecure ? @"https" : @"http";
        NSURL *origin = [NSURL URLWithString:[NSString stringWithFormat:@"%@://%@/", scheme, domain]];
        if (origin != nil) {
            props[NSHTTPCookieOriginURL] = origin;
            cookie = [NSHTTPCookie cookieWithProperties:props];
        }
    }
    return cookie;
}

int keyline_chrome_validate_cookie_for_test(
    const char *cookie_json_utf8,
    int *out_is_secure,
    int *out_is_httponly,
    int *out_has_lax_samesite
) {
    @autoreleasepool {
        if (cookie_json_utf8 == NULL) return -1;
        NSData *data = [NSData dataWithBytes:cookie_json_utf8 length:strlen(cookie_json_utf8)];
        id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if (![parsed isKindOfClass:[NSDictionary class]]) return -1;
        NSHTTPCookie *cookie = keyline_build_http_cookie((NSDictionary *)parsed);
        if (cookie == nil) return -1;
        if (out_is_secure != NULL) *out_is_secure = cookie.isSecure ? 1 : 0;
        if (out_is_httponly != NULL) *out_is_httponly = cookie.isHTTPOnly ? 1 : 0;
        if (out_has_lax_samesite != NULL) {
            if (@available(macOS 10.15, *)) {
                *out_has_lax_samesite = [cookie.sameSitePolicy isEqualToString:NSHTTPCookieSameSiteLax] ? 1 : 0;
            } else {
                *out_has_lax_samesite = 0;
            }
        }
        return 0;
    }
}

static void keyline_inject_cookie_batches(
    WKHTTPCookieStore *store,
    NSArray<NSHTTPCookie *> *cookies,
    NSUInteger offset,
    NSUInteger importedCount,
    NSUInteger skippedCount,
    NSUInteger domainCount,
    void *ctx,
    KeylineCookieImportCallback cb
) {
    static const NSUInteger kBatchSize = 150;
    if (offset >= cookies.count) {
        @autoreleasepool {
            NSDictionary *summary = @{
                @"importedCount": @(importedCount),
                @"skippedCount": @(skippedCount),
                @"domainCount": @(domainCount),
            };
            NSError *err = nil;
            NSData *data = [NSJSONSerialization dataWithJSONObject:summary options:0 error:&err];
            NSString *jsonStr = data != nil
                ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]
                : @"{\"importedCount\":0,\"skippedCount\":0,\"domainCount\":0}";
            cb(ctx, jsonStr.UTF8String, NULL);
        }
        return;
    }

    NSUInteger end = MIN(offset + kBatchSize, cookies.count);
    dispatch_group_t group = dispatch_group_create();
    for (NSUInteger i = offset; i < end; i += 1) {
        NSHTTPCookie *cookie = cookies[i];
        dispatch_group_enter(group);
        [store setCookie:cookie completionHandler:^{
            dispatch_group_leave(group);
        }];
    }

    dispatch_group_notify(group, dispatch_get_main_queue(), ^{
        keyline_inject_cookie_batches(
            store,
            cookies,
            end,
            importedCount,
            skippedCount,
            domainCount,
            ctx,
            cb
        );
    });
}

void keyline_browser_import_cookies(
    const char *cookies_json_utf8,
    void *ctx,
    KeylineCookieImportCallback cb
) {
    if (cb == NULL) {
        return;
    }
    if (cookies_json_utf8 == NULL) {
        cb(ctx, NULL, "Cookie payload is null");
        return;
    }
    NSData *jsonData = [NSData dataWithBytes:cookies_json_utf8 length:strlen(cookies_json_utf8)];
    NSError *parseErr = nil;
    id parsed = [NSJSONSerialization JSONObjectWithData:jsonData options:0 error:&parseErr];
    if (parseErr != nil || ![parsed isKindOfClass:[NSArray class]]) {
        NSString *msg = parseErr.localizedDescription ?: KL_TR(@"Cookie JSON 解析失败", @"Failed to parse cookie JSON");
        cb(ctx, NULL, msg.UTF8String);
        return;
    }

    NSArray *rawItems = (NSArray *)parsed;
    NSMutableArray<NSHTTPCookie *> *validCookies = [NSMutableArray arrayWithCapacity:rawItems.count];
    NSMutableSet<NSString *> *domains = [NSMutableSet set];
    NSUInteger skipped = 0;

    for (id obj in rawItems) {
        if (![obj isKindOfClass:[NSDictionary class]]) {
            skipped += 1;
            continue;
        }
        NSHTTPCookie *cookie = keyline_build_http_cookie((NSDictionary *)obj);
        if (cookie == nil) {
            skipped += 1;
            continue;
        }
        [validCookies addObject:cookie];
        NSString *normDomain = [cookie.domain stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]].lowercaseString;
        if (normDomain.length > 0) {
            [domains addObject:normDomain];
        }
    }

    NSUInteger importedCount = validCookies.count;
    NSUInteger domainCount = domains.count;

    void (^runImport)(void) = ^{
        WKHTTPCookieStore *store = [WKWebsiteDataStore defaultDataStore].httpCookieStore;
        if (store == nil) {
            cb(ctx, NULL, KL_TR("无法访问内置浏览器 Cookie 存储", "Unable to access built-in browser cookie store"));
            return;
        }
        keyline_inject_cookie_batches(store, validCookies, 0, importedCount, skipped, domainCount, ctx, cb);
    };

    if ([NSThread isMainThread]) {
        runImport();
    } else {
        dispatch_async(dispatch_get_main_queue(), runImport);
    }
}
