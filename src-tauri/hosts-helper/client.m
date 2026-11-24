#import "bridge.h"
#import "ipc.h"

static char *KHResult(NSDictionary *result) {
    NSString *json = [[NSString alloc] initWithData:KHEncode(result) encoding:NSUTF8StringEncoding];
    return strdup(json.UTF8String);
}

char *keyline_hosts_writer(const char *request_json, const char *host_bundle_id) {
    @autoreleasepool {
        if (request_json == NULL || host_bundle_id == NULL ||
            strnlen(request_json, KHMaxWireBytes + 1) > KHMaxWireBytes) {
            return KHResult(KHFailure(@"invalidRequest", @"Hosts 请求内容无效。"));
        }
        NSString *bundleID = [NSString stringWithUTF8String:host_bundle_id];
        NSString *requirement = KHPeerRequirement(bundleID, @"keyline-hosts-writer");
        if (!requirement) return KHResult(KHFailure(@"invalidSignature", @"无法验证 Keyline 写入助手的签名。"));
        NSXPCConnection *connection = [[NSXPCConnection alloc]
            initWithMachServiceName:KHServiceLabel(bundleID) options:NSXPCConnectionPrivileged];
        connection.remoteObjectInterface = [NSXPCInterface interfaceWithProtocol:@protocol(KHWriterProtocol)];
        [connection setCodeSigningRequirement:requirement];
        [connection resume];

        __block NSData *response = nil;
        __block NSError *replyError = nil;
        dispatch_semaphore_t completed = dispatch_semaphore_create(0);
        id<KHWriterProtocol> proxy = [connection remoteObjectProxyWithErrorHandler:^(NSError *error) {
            replyError = error;
            dispatch_semaphore_signal(completed);
        }];
        NSData *request = [NSData dataWithBytes:request_json length:strlen(request_json)];
        [proxy handleRequest:request reply:^(NSData *reply) {
            response = reply;
            dispatch_semaphore_signal(completed);
        }];
        long wait = dispatch_semaphore_wait(completed, dispatch_time(DISPATCH_TIME_NOW, 8 * NSEC_PER_SEC));
        [connection invalidate];
        if (wait != 0) {
            return KHResult(KHFailure(@"writerTimeout", @"等待 Hosts 写入助手响应超时。"));
        }
        if (replyError) {
            NSLog(@"Hosts writer XPC failed: %@ (%ld)", replyError.domain, (long)replyError.code);
            return KHResult(KHFailure(@"writerUnavailable", @"未收到 Hosts 写入助手的响应。"));
        }
        if (response.length == 0 || response.length > KHMaxWireBytes) {
            return KHResult(KHFailure(@"invalidResponse", @"Hosts 写入助手返回的内容无效。"));
        }
        NSString *json = [[NSString alloc] initWithData:response encoding:NSUTF8StringEncoding];
        if (!json) return KHResult(KHFailure(@"invalidResponse", @"Hosts 写入助手返回的内容无效。"));
        return strdup(json.UTF8String);
    }
}
