#import <Foundation/Foundation.h>
#import <ServiceManagement/ServiceManagement.h>

// Status codes shared with src-tauri/src/autostart.rs:
// 0 = not_registered
// 1 = enabled
// 2 = requires_approval
// 3 = unsupported (e.g. non-.app dev binary or macOS < 13)

static BOOL keyline_autostart_has_app_bundle(void) {
    NSBundle *bundle = [NSBundle mainBundle];
    NSString *bid = bundle.bundleIdentifier;
    NSString *path = bundle.bundlePath;
    return bid.length > 0 && path.length > 0 && [path hasSuffix:@".app"];
}

int keyline_autostart_status(void) {
    @autoreleasepool {
        if (!keyline_autostart_has_app_bundle()) {
            return 3;
        }
        if (@available(macOS 13.0, *)) {
            SMAppServiceStatus status = [SMAppService mainAppService].status;
            switch (status) {
                case SMAppServiceStatusEnabled:
                    return 1;
                case SMAppServiceStatusRequiresApproval:
                    return 2;
                case SMAppServiceStatusNotRegistered:
                case SMAppServiceStatusNotFound:
                default:
                    return 0;
            }
        }
        return 3;
    }
}

int keyline_autostart_set_enabled(int enabled) {
    @autoreleasepool {
        if (!keyline_autostart_has_app_bundle()) {
            return -1;
        }
        if (@available(macOS 13.0, *)) {
            SMAppService *service = [SMAppService mainAppService];
            NSError *error = nil;
            BOOL ok = NO;
            if (enabled) {
                ok = [service registerAndReturnError:&error];
            } else {
                ok = [service unregisterAndReturnError:&error];
            }
            if (!ok) {
                // If already enabled / requires approval after register, return actual status.
                int current = keyline_autostart_status();
                if (enabled && (current == 1 || current == 2)) {
                    return current;
                }
                if (!enabled && current == 0) {
                    return 0;
                }
                return -2;
            }
            return keyline_autostart_status();
        }
        return -1;
    }
}
