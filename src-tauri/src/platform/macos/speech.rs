use std::{
    ffi::{CStr, CString},
    os::raw::{c_char, c_int},
    sync::OnceLock,
};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

type SpeechCallback = extern "C" fn(*const c_char, *const c_char, c_int, *const c_char);

extern "C" {
    fn keyline_speech_register_callback(callback: SpeechCallback);
    fn keyline_speech_start(locale_utf8: *const c_char);
    fn keyline_speech_stop();
}

static SPEECH_APP: OnceLock<AppHandle> = OnceLock::new();

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct VoiceDictationPayload {
    state: String,
    text: String,
    is_final: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    permission_kind: Option<&'static str>,
}

fn infer_permission_kind(error: Option<&str>) -> Option<&'static str> {
    let message = error?;
    let lower = message.to_ascii_lowercase();
    if (message.contains("麦克风")
        && (message.contains("权限") || message.contains("允许") || message.contains("系统设置")))
        || (lower.contains("microphone")
            && (lower.contains("permission")
                || lower.contains("allow")
                || lower.contains("system settings")))
    {
        Some("microphone")
    } else if (message.contains("语音识别")
        && (message.contains("权限") || message.contains("允许") || message.contains("系统设置")))
        || (lower.contains("speech recognition")
            && (lower.contains("permission")
                || lower.contains("allow")
                || lower.contains("system settings")))
    {
        Some("speech_recognition")
    } else {
        None
    }
}

extern "C" fn on_speech_event(
    state: *const c_char,
    text: *const c_char,
    is_final: c_int,
    error_msg: *const c_char,
) {
    let Some(app) = SPEECH_APP.get() else {
        return;
    };
    let state_str = if state.is_null() {
        "stopped".to_owned()
    } else {
        unsafe { CStr::from_ptr(state) }.to_string_lossy().into_owned()
    };
    let text_str = if text.is_null() {
        String::new()
    } else {
        unsafe { CStr::from_ptr(text) }.to_string_lossy().into_owned()
    };
    let error_opt = if error_msg.is_null() {
        None
    } else {
        let s = unsafe { CStr::from_ptr(error_msg) }.to_string_lossy().into_owned();
        if s.trim().is_empty() { None } else { Some(s) }
    };
    let permission_kind = infer_permission_kind(error_opt.as_deref());
    let payload = VoiceDictationPayload {
        state: state_str,
        text: text_str,
        is_final: is_final != 0,
        error: error_opt,
        permission_kind,
    };
    let _ = app.emit("voice-dictation-event", payload);
}

pub(crate) fn start_voice_dictation(app: &AppHandle, locale: Option<&str>) -> Result<(), String> {
    let _ = SPEECH_APP.set(app.clone());
    unsafe {
        keyline_speech_register_callback(on_speech_event);
    }
    let default_locale = crate::i18n::tr("zh-CN", "en-US");
    let clean_locale = locale.unwrap_or(default_locale).trim();
    let c_locale = CString::new(if clean_locale.is_empty() {
        default_locale
    } else {
        clean_locale
    })
    .map_err(|_| {
        crate::i18n::tr(
            "无效的语音识别语言标识。",
            "Invalid speech recognition locale identifier.",
        )
        .to_owned()
    })?;
    unsafe {
        keyline_speech_start(c_locale.as_ptr());
    }
    Ok(())
}

pub(crate) fn stop_voice_dictation() {
    unsafe {
        keyline_speech_stop();
    }
}
