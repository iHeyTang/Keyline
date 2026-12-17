#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#import <string.h>
#include <stdbool.h>

extern bool keyline_is_english(void);
#define KL_TR(zh, en) (keyline_is_english() ? (en) : (zh))

typedef void (*KeylineNotificationClickCallback)(const char *target_json);

static BOOL keyline_has_app_bundle(void) {
    NSBundle *bundle = [NSBundle mainBundle];
    NSString *bid = bundle.bundleIdentifier;
    NSString *path = bundle.bundlePath;
    return bid.length > 0 && [path hasSuffix:@".app"];
}

static void keyline_copy_cstr(char *buf, size_t buf_len, NSString * _Nullable text) {
    if (buf == NULL || buf_len == 0) {
        return;
    }
    if (text.length == 0) {
        buf[0] = '\0';
        return;
    }
    const char *utf8 = text.UTF8String;
    if (utf8 == NULL) {
        buf[0] = '\0';
        return;
    }
    strncpy(buf, utf8, buf_len - 1);
    buf[buf_len - 1] = '\0';
}

static UNMutableNotificationContent *keyline_build_notification_content(
    NSString *title,
    NSString * _Nullable subtitle,
    NSString *body,
    NSString * _Nullable target
) {
    UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
    content.title = title;
    if (subtitle.length > 0) {
        content.subtitle = subtitle;
    }
    content.body = body;
    content.sound = [UNNotificationSound defaultSound];
    if (target.length > 0) {
        content.userInfo = @{ @"target": target };
    }
    return content;
}

@interface KeylineNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@property (nonatomic, assign) KeylineNotificationClickCallback clickCallback;
@end

@implementation KeylineNotificationDelegate

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
    (void)center;
    (void)notification;
    if (@available(macOS 11.0, *)) {
        completionHandler(
            UNNotificationPresentationOptionBanner
            | UNNotificationPresentationOptionList
            | UNNotificationPresentationOptionSound
        );
    } else {
        completionHandler(UNNotificationPresentationOptionSound);
    }
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
    (void)center;
    KeylineNotificationClickCallback cb = self.clickCallback;
    if (cb != NULL) {
        id target = response.notification.request.content.userInfo[@"target"];
        NSString *targetStr = [target isKindOfClass:[NSString class]] ? (NSString *)target : nil;
        dispatch_async(dispatch_get_main_queue(), ^{
            cb(targetStr != nil ? targetStr.UTF8String : NULL);
        });
    }
    completionHandler();
}

@end

static KeylineNotificationDelegate *g_delegate = nil;

void keyline_notifications_install(KeylineNotificationClickCallback cb) {
    if (!keyline_has_app_bundle()) {
        return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!keyline_has_app_bundle()) {
            return;
        }
        if (g_delegate == nil) {
            g_delegate = [[KeylineNotificationDelegate alloc] init];
        }
        g_delegate.clickCallback = cb;
        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        center.delegate = g_delegate;
    });
}

void keyline_notifications_request_permission(void) {
    @autoreleasepool {
        if (!keyline_has_app_bundle()) {
            return;
        }
        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        UNAuthorizationOptions opts = UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
        [center requestAuthorizationWithOptions:opts completionHandler:^(BOOL granted, NSError * _Nullable error) {
            (void)granted;
            (void)error;
        }];
    }
}

void keyline_notifications_deliver(
    const char *identifier,
    const char *title,
    const char *subtitle,
    const char *body,
    const char *target_json
) {
    @autoreleasepool {
        if (!keyline_has_app_bundle() || identifier == NULL || title == NULL) {
            return;
        }
        NSString *nsId = [NSString stringWithUTF8String:identifier];
        NSString *nsTitle = [NSString stringWithUTF8String:title];
        NSString *nsSubtitle = (subtitle != NULL && subtitle[0] != '\0')
            ? [NSString stringWithUTF8String:subtitle]
            : nil;
        NSString *nsBody = (body != NULL && body[0] != '\0')
            ? [NSString stringWithUTF8String:body]
            : @"";
        NSString *nsTarget = (target_json != NULL && target_json[0] != '\0')
            ? [NSString stringWithUTF8String:target_json]
            : nil;

        if (nsId.length == 0 || nsTitle.length == 0) {
            return;
        }

        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        UNAuthorizationOptions opts = UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
        [center requestAuthorizationWithOptions:opts completionHandler:^(BOOL granted, NSError * _Nullable error) {
            if (!granted || error != nil) {
                return;
            }
            UNMutableNotificationContent *content = keyline_build_notification_content(
                nsTitle, nsSubtitle, nsBody, nsTarget
            );
            UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:nsId
                                                                                  content:content
                                                                                  trigger:nil];
            [center addNotificationRequest:request withCompletionHandler:^(NSError * _Nullable addErr) {
                (void)addErr;
            }];
        }];
    }
}

// Status codes shared with src-tauri/src/platform/macos/notifications.rs:
// 0 = delivered (banner/alert enabled)
// 1 = banners_disabled (authorized, but alertStyle == None or alertSetting != Enabled)
// 2 = delivered_quietly (provisional authorization or mirrored display)
// 3 = denied (permission denied / not granted)
// 4 = unsupported (not running inside a .app bundle)
// 5 = failed (error or timeout)
//
// alert_style_out:
// 0 = none, 1 = banner, 2 = alert, -1 = unknown
int keyline_notifications_deliver_sync(
    const char *identifier,
    const char *title,
    const char *subtitle,
    const char *body,
    const char *target_json,
    int *alert_style_out,
    int *display_mirrored_out,
    char *error_buf,
    size_t error_buf_len
) {
    @autoreleasepool {
        if (alert_style_out != NULL) {
            *alert_style_out = -1;
        }
        BOOL mirrored = CGDisplayIsInMirrorSet(CGMainDisplayID());
        if (display_mirrored_out != NULL) {
            *display_mirrored_out = mirrored ? 1 : 0;
        }
        if (error_buf != NULL && error_buf_len > 0) {
            error_buf[0] = '\0';
        }

        if (!keyline_has_app_bundle()) {
            return 4;
        }
        if (identifier == NULL || title == NULL) {
            keyline_copy_cstr(error_buf, error_buf_len, KL_TR(@"通知标识或标题为空。", @"Notification identifier or title is empty."));
            return 5;
        }

        NSString *nsId = [NSString stringWithUTF8String:identifier];
        NSString *nsTitle = [NSString stringWithUTF8String:title];
        NSString *nsSubtitle = (subtitle != NULL && subtitle[0] != '\0')
            ? [NSString stringWithUTF8String:subtitle]
            : nil;
        NSString *nsBody = (body != NULL && body[0] != '\0')
            ? [NSString stringWithUTF8String:body]
            : @"";
        NSString *nsTarget = (target_json != NULL && target_json[0] != '\0')
            ? [NSString stringWithUTF8String:target_json]
            : nil;

        if (nsId.length == 0 || nsTitle.length == 0) {
            keyline_copy_cstr(error_buf, error_buf_len, KL_TR(@"通知标识或标题为空。", @"Notification identifier or title is empty."));
            return 5;
        }

        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        if (g_delegate != nil && center.delegate == nil) {
            center.delegate = g_delegate;
        }

        dispatch_semaphore_t authSem = dispatch_semaphore_create(0);
        __block BOOL authGranted = NO;
        __block NSError *authError = nil;
        UNAuthorizationOptions opts = UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
        [center requestAuthorizationWithOptions:opts completionHandler:^(BOOL granted, NSError * _Nullable error) {
            authGranted = granted;
            authError = error;
            dispatch_semaphore_signal(authSem);
        }];
        if (dispatch_semaphore_wait(authSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(20 * NSEC_PER_SEC))) != 0) {
            keyline_copy_cstr(error_buf, error_buf_len, KL_TR(@"等待系统通知授权响应超时。", @"Timed out waiting for system notification authorization."));
            return 5;
        }
        if (authError != nil) {
            keyline_copy_cstr(error_buf, error_buf_len, authError.localizedDescription ?: KL_TR(@"请求系统通知权限失败。", @"Failed to request system notification permission."));
            return 5;
        }
        if (!authGranted) {
            return 3;
        }

        dispatch_semaphore_t settingsSem = dispatch_semaphore_create(0);
        __block UNAuthorizationStatus authStatus = UNAuthorizationStatusAuthorized;
        __block UNNotificationSetting alertSetting = UNNotificationSettingEnabled;
        __block UNAlertStyle alertStyle = UNAlertStyleBanner;
        [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
            authStatus = settings.authorizationStatus;
            alertSetting = settings.alertSetting;
            alertStyle = settings.alertStyle;
            dispatch_semaphore_signal(settingsSem);
        }];
        dispatch_semaphore_wait(settingsSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC)));

        if (alert_style_out != NULL) {
            switch (alertStyle) {
                case UNAlertStyleNone:
                    *alert_style_out = 0;
                    break;
                case UNAlertStyleBanner:
                    *alert_style_out = 1;
                    break;
                case UNAlertStyleAlert:
                    *alert_style_out = 2;
                    break;
                default:
                    *alert_style_out = -1;
                    break;
            }
        }

        if (authStatus == UNAuthorizationStatusDenied) {
            return 3;
        }

        UNMutableNotificationContent *content = keyline_build_notification_content(
            nsTitle, nsSubtitle, nsBody, nsTarget
        );
        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:nsId
                                                                              content:content
                                                                              trigger:nil];
        dispatch_semaphore_t addSem = dispatch_semaphore_create(0);
        __block NSError *addError = nil;
        [center addNotificationRequest:request withCompletionHandler:^(NSError * _Nullable err) {
            addError = err;
            dispatch_semaphore_signal(addSem);
        }];
        if (dispatch_semaphore_wait(addSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC))) != 0) {
            keyline_copy_cstr(error_buf, error_buf_len, KL_TR(@"提交系统通知超时。", @"Timed out delivering system notification."));
            return 5;
        }
        if (addError != nil) {
            keyline_copy_cstr(error_buf, error_buf_len, addError.localizedDescription ?: KL_TR(@"提交系统通知失败。", @"Failed to deliver system notification."));
            return 5;
        }

        mirrored = CGDisplayIsInMirrorSet(CGMainDisplayID());
        if (display_mirrored_out != NULL) {
            *display_mirrored_out = mirrored ? 1 : 0;
        }
        if (alertStyle == UNAlertStyleNone || alertSetting != UNNotificationSettingEnabled) {
            return 1;
        }
        if (authStatus == UNAuthorizationStatusProvisional || mirrored) {
            return 2;
        }
        return 0;
    }
}
