#import <ApplicationServices/ApplicationServices.h>
#import <AVFoundation/AVFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <Speech/Speech.h>
#import <UserNotifications/UserNotifications.h>

// Status codes shared with src-tauri/src/permissions.rs:
// 0 = not_determined, 1 = granted, 2 = denied, 3 = restricted, 4 = unsupported

static BOOL keyline_perm_has_app_bundle(void) {
    NSBundle *bundle = [NSBundle mainBundle];
    NSString *bid = bundle.bundleIdentifier;
    NSString *path = bundle.bundlePath;
    return bid.length > 0 && path.length > 0 && [path hasSuffix:@".app"];
}

int keyline_perm_microphone_status(void) {
    AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    switch (status) {
        case AVAuthorizationStatusAuthorized:
            return 1;
        case AVAuthorizationStatusNotDetermined:
            return 0;
        case AVAuthorizationStatusRestricted:
            return 3;
        case AVAuthorizationStatusDenied:
        default:
            return 2;
    }
}

int keyline_perm_speech_status(void) {
    SFSpeechRecognizerAuthorizationStatus status = [SFSpeechRecognizer authorizationStatus];
    switch (status) {
        case SFSpeechRecognizerAuthorizationStatusAuthorized:
            return 1;
        case SFSpeechRecognizerAuthorizationStatusNotDetermined:
            return 0;
        case SFSpeechRecognizerAuthorizationStatusRestricted:
            return 3;
        case SFSpeechRecognizerAuthorizationStatusDenied:
        default:
            return 2;
    }
}

int keyline_perm_accessibility_status(void) {
    return AXIsProcessTrusted() ? 1 : 2;
}

int keyline_perm_input_monitoring_status(void) {
    return CGPreflightListenEventAccess() ? 1 : 2;
}

int keyline_perm_screen_recording_status(void) {
    return CGPreflightScreenCaptureAccess() ? 1 : 2;
}

int keyline_perm_notifications_status(void) {
    if (!keyline_perm_has_app_bundle()) {
        return 4;
    }
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block int result = 0;
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        switch (settings.authorizationStatus) {
            case UNAuthorizationStatusAuthorized:
            case UNAuthorizationStatusProvisional:
                result = 1;
                break;
            case UNAuthorizationStatusNotDetermined:
                result = 0;
                break;
            case UNAuthorizationStatusDenied:
            default:
                result = 2;
                break;
        }
        dispatch_semaphore_signal(sem);
    }];
    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(800 * NSEC_PER_MSEC)));
    return result;
}

int keyline_perm_request_microphone(void) {
    int current = keyline_perm_microphone_status();
    if (current != 0) {
        return current;
    }
    if (!keyline_perm_has_app_bundle()) {
        return 4;
    }
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block int result = 2;
    [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
        result = granted ? 1 : 2;
        dispatch_semaphore_signal(sem);
    }];
    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(30 * NSEC_PER_SEC)));
    return result;
}

int keyline_perm_request_speech(void) {
    int current = keyline_perm_speech_status();
    if (current != 0) {
        return current;
    }
    if (!keyline_perm_has_app_bundle()) {
        return 4;
    }
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block int result = 2;
    [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
        switch (status) {
            case SFSpeechRecognizerAuthorizationStatusAuthorized:
                result = 1;
                break;
            case SFSpeechRecognizerAuthorizationStatusRestricted:
                result = 3;
                break;
            case SFSpeechRecognizerAuthorizationStatusNotDetermined:
                result = 0;
                break;
            case SFSpeechRecognizerAuthorizationStatusDenied:
            default:
                result = 2;
                break;
        }
        dispatch_semaphore_signal(sem);
    }];
    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(30 * NSEC_PER_SEC)));
    return result;
}

int keyline_perm_request_accessibility(void) {
    NSDictionary *opts = @{ (__bridge NSString *)kAXTrustedCheckOptionPrompt: @YES };
    return AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts) ? 1 : 2;
}

int keyline_perm_request_input_monitoring(void) {
    return CGRequestListenEventAccess() ? 1 : 2;
}

int keyline_perm_request_screen_recording(void) {
    return CGRequestScreenCaptureAccess() ? 1 : 2;
}

int keyline_perm_request_notifications(void) {
    if (!keyline_perm_has_app_bundle()) {
        return 4;
    }
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block int result = 2;
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    UNAuthorizationOptions opts = UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
    [center requestAuthorizationWithOptions:opts completionHandler:^(BOOL granted, NSError * _Nullable error) {
        (void)error;
        result = granted ? 1 : 2;
        dispatch_semaphore_signal(sem);
    }];
    dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(30 * NSEC_PER_SEC)));
    return result;
}
