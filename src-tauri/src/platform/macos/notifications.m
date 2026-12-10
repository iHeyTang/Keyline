#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>

typedef void (*KeylineNotificationClickCallback)(const char *target_json);

static BOOL keyline_has_app_bundle(void) {
    NSBundle *bundle = [NSBundle mainBundle];
    NSString *bid = bundle.bundleIdentifier;
    NSString *path = bundle.bundlePath;
    return bid.length > 0 && [path hasSuffix:@".app"];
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

void keyline_notifications_deliver(
    const char *identifier,
    const char *title,
    const char *subtitle,
    const char *body,
    const char *target_json
) {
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
        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = nsTitle;
        if (nsSubtitle.length > 0) {
            content.subtitle = nsSubtitle;
        }
        content.body = nsBody;
        content.sound = [UNNotificationSound defaultSound];
        if (nsTarget.length > 0) {
            content.userInfo = @{ @"target": nsTarget };
        }
        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:nsId
                                                                              content:content
                                                                              trigger:nil];
        [center addNotificationRequest:request withCompletionHandler:^(NSError * _Nullable addErr) {
            (void)addErr;
        }];
    }];
}
