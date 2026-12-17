#import <ApplicationServices/ApplicationServices.h>
#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <Speech/Speech.h>
#include <stdbool.h>

extern bool keyline_is_english(void);
#define KL_TR(zh, en) (keyline_is_english() ? (en) : (zh))

int keyline_synthesize_paste(void) {
    if (!AXIsProcessTrusted()) {
        return 0;
    }
    CGEventRef down = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)9, true);
    CGEventRef up = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)9, false);
    if (!down || !up) {
        if (down) CFRelease(down);
        if (up) CFRelease(up);
        return 0;
    }
    CGEventSetFlags(down, kCGEventFlagMaskCommand);
    CGEventSetFlags(up, kCGEventFlagMaskCommand);
    CGEventPost(kCGHIDEventTap, down);
    CGEventPost(kCGHIDEventTap, up);
    CFRelease(down);
    CFRelease(up);
    return 1;
}

typedef void (*KeylineSpeechCallback)(
    const char *state,
    const char *text,
    int is_final,
    const char *error_msg
);

static KeylineSpeechCallback g_speech_callback = NULL;
static AVAudioEngine *g_audio_engine = nil;
static SFSpeechRecognizer *g_recognizer = nil;
static SFSpeechAudioBufferRecognitionRequest *g_request = nil;
static SFSpeechRecognitionTask *g_task = nil;
static BOOL g_listening = NO;
static uint64_t g_session_seq = 0;

static BOOL keyline_speech_has_app_bundle(void) {
    NSBundle *bundle = [NSBundle mainBundle];
    NSString *bundleId = bundle.bundleIdentifier;
    NSString *bundlePath = bundle.bundlePath;
    if (bundleId.length == 0) return NO;
    if (bundlePath.length == 0 || ![bundlePath hasSuffix:@".app"]) return NO;
    return YES;
}

static void keyline_emit_speech(
    const char *state,
    NSString *text,
    BOOL isFinal,
    NSString *errorMsg
) {
    KeylineSpeechCallback cb = g_speech_callback;
    if (!cb) return;
    cb(
        state ? state : "stopped",
        text ? text.UTF8String : "",
        isFinal ? 1 : 0,
        errorMsg ? errorMsg.UTF8String : ""
    );
}

static void keyline_speech_teardown_locked(void) {
    g_listening = NO;
    if (g_audio_engine) {
        if (g_audio_engine.isRunning) {
            [g_audio_engine stop];
        }
        @try {
            [g_audio_engine.inputNode removeTapOnBus:0];
        } @catch (NSException *ignored) {
            (void)ignored;
        }
        g_audio_engine = nil;
    }
    if (g_request) {
        [g_request endAudio];
        g_request = nil;
    }
    if (g_task) {
        [g_task cancel];
        g_task = nil;
    }
    g_recognizer = nil;
}

static void keyline_speech_begin_capture(NSString *localeId, uint64_t seq) {
    if (seq != g_session_seq) return;
    keyline_speech_teardown_locked();

    NSLocale *locale = localeId.length > 0
        ? [NSLocale localeWithLocaleIdentifier:localeId]
        : [NSLocale localeWithLocaleIdentifier:KL_TR(@"zh-CN", @"en-US")];
    SFSpeechRecognizer *recognizer = [[SFSpeechRecognizer alloc] initWithLocale:locale];
    if (!recognizer) {
        recognizer = [[SFSpeechRecognizer alloc] init];
    }
    if (!recognizer || !recognizer.isAvailable) {
        keyline_emit_speech("error", @"", NO, KL_TR(@"系统语音识别当前不可用，请检查系统语言与听写设置。", @"System speech recognition is currently unavailable. Please check your system language and dictation settings."));
        return;
    }

    AVAudioEngine *engine = [[AVAudioEngine alloc] init];
    SFSpeechAudioBufferRecognitionRequest *request = [[SFSpeechAudioBufferRecognitionRequest alloc] init];
    request.shouldReportPartialResults = YES;
    if (@available(macOS 13.0, *)) {
        request.addsPunctuation = YES;
    }

    AVAudioInputNode *inputNode = engine.inputNode;
    AVAudioFormat *format = [inputNode outputFormatForBus:0];
    if (!format || format.channelCount == 0 || format.sampleRate <= 0) {
        keyline_emit_speech("error", @"", NO, KL_TR(@"未检测到可用麦克风输入设备。", @"No available microphone input device detected."));
        return;
    }

    g_recognizer = recognizer;
    g_audio_engine = engine;
    g_request = request;
    g_listening = YES;

    [inputNode removeTapOnBus:0];
    [inputNode installTapOnBus:0
                    bufferSize:1024
                        format:format
                         block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) {
        (void)when;
        if (g_request && g_listening && seq == g_session_seq) {
            [g_request appendAudioPCMBuffer:buffer];
        }
    }];

    [engine prepare];
    NSError *startError = nil;
    if (![engine startAndReturnError:&startError]) {
        keyline_speech_teardown_locked();
        NSString *msg = startError.localizedDescription.length > 0
            ? (keyline_is_english()
                ? [NSString stringWithFormat:@"Unable to start microphone: %@", startError.localizedDescription]
                : [NSString stringWithFormat:@"无法启动麦克风：%@", startError.localizedDescription])
            : KL_TR(@"无法启动麦克风录音。", @"Unable to start microphone recording.");
        keyline_emit_speech("error", @"", NO, msg);
        return;
    }

    keyline_emit_speech("listening", @"", NO, @"");

    g_task = [recognizer recognitionTaskWithRequest:request
                                      resultHandler:^(SFSpeechRecognitionResult * _Nullable result, NSError * _Nullable error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (seq != g_session_seq) return;
            if (result) {
                NSString *transcript = result.bestTranscription.formattedString ?: @"";
                keyline_emit_speech(
                    result.isFinal ? "stopped" : "listening",
                    transcript,
                    result.isFinal,
                    @""
                );
                if (result.isFinal) {
                    keyline_speech_teardown_locked();
                }
            }
            if (error) {
                BOOL wasListening = g_listening;
                keyline_speech_teardown_locked();
                // Ignore cancellation errors triggered when user clicks stop
                if (wasListening && error.code != 216 && error.code != 203 && error.code != 301) {
                    keyline_emit_speech("error", @"", NO, error.localizedDescription ?: KL_TR(@"语音识别中断。", @"Speech recognition was interrupted."));
                } else {
                    keyline_emit_speech("stopped", @"", YES, @"");
                }
            }
        });
    }];
}

void keyline_speech_register_callback(KeylineSpeechCallback callback) {
    g_speech_callback = callback;
}

void keyline_speech_start(const char *locale_utf8) {
    NSString *localeId = (locale_utf8 && locale_utf8[0] != '\0')
        ? [NSString stringWithUTF8String:locale_utf8]
        : KL_TR(@"zh-CN", @"en-US");
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!keyline_speech_has_app_bundle()) {
            keyline_emit_speech("error", @"", NO, KL_TR(@"语音输入需要在 Keyline 应用包中运行。", @"Voice input requires running inside the Keyline app bundle."));
            return;
        }
        g_session_seq += 1;
        uint64_t seq = g_session_seq;

        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL micGranted) {
            if (!micGranted) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (seq != g_session_seq) return;
                    keyline_emit_speech("error", @"", NO, KL_TR(@"请在「系统设置 → 隐私与安全性 → 麦克风」中允许 Keyline 访问麦克风。", @"Please allow Keyline to access the microphone in System Settings → Privacy & Security → Microphone."));
                });
                return;
            }
            [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (seq != g_session_seq) return;
                    if (status != SFSpeechRecognizerAuthorizationStatusAuthorized) {
                        keyline_emit_speech("error", @"", NO, KL_TR(@"请在「系统设置 → 隐私与安全性 → 语音识别」中允许 Keyline 使用语音识别。", @"Please allow Keyline to use Speech Recognition in System Settings → Privacy & Security → Speech Recognition."));
                        return;
                    }
                    keyline_speech_begin_capture(localeId, seq);
                });
            }];
        }];
    });
}

void keyline_speech_stop(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        g_session_seq += 1;
        BOOL wasListening = g_listening;
        if (g_audio_engine) {
            if (g_audio_engine.isRunning) {
                [g_audio_engine stop];
            }
            @try {
                [g_audio_engine.inputNode removeTapOnBus:0];
            } @catch (NSException *ignored) {
                (void)ignored;
            }
            g_audio_engine = nil;
        }
        if (g_request) {
            [g_request endAudio];
            g_request = nil;
        }
        if (g_task) {
            [g_task finish];
            g_task = nil;
        }
        g_recognizer = nil;
        g_listening = NO;
        if (wasListening) {
            keyline_emit_speech("stopped", @"", YES, @"");
        }
    });
}
