import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  detectSystemPermissionFromMessage,
  type SystemPermissionKind,
} from "./system-permissions";
import { usePlatformCapabilities } from "./platform-capabilities";
import { tr, useI18n } from "./i18n.ts";
import {
  DEFAULT_VOICE_LEVEL_BARS,
  formatVoiceDuration,
  IDLE_VOICE_LEVELS,
  insertTranscriptAtSelection,
  isCloudVoiceSupported,
  type TextSelectionRange,
  type VoiceTranscriptionRequest,
  type VoiceTranscriptionResult,
} from "./voice-audio.ts";
import { useCloudVoiceRecorder } from "./useCloudVoiceRecorder.ts";

interface NativeVoiceEvent {
  state: "listening" | "stopped" | "error";
  text: string;
  isFinal: boolean;
  error?: string;
  permissionKind?: SystemPermissionKind;
}

interface WebSpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

export type DesktopVoiceEngineMode = "native" | "cloud";
export type DesktopVoicePhase = "idle" | "requesting_mic" | "listening" | "transcribing" | "failed";

export interface LastVoiceInsertSnapshot {
  insertedText: string;
  previousText: string;
  mergedText: string;
  charCount: number;
}

export function useVoiceDictation({
  getCurrentText,
  getSelectionRange,
  onTextChange,
  locale,
  preferredEngine,
}: {
  getCurrentText: () => string;
  getSelectionRange?: () => TextSelectionRange | null;
  onTextChange: (nextText: string) => void;
  locale?: string;
  preferredEngine?: DesktopVoiceEngineMode;
}) {
  const { locale: appLocale } = useI18n();
  const caps = usePlatformCapabilities();
  const hasNativeSpeech = isTauri()
    ? caps.voiceDictation
    : (typeof window !== "undefined" && ("SpeechRecognition" in window || "webkitSpeechRecognition" in window));
  const hasCloudRecorder = isCloudVoiceSupported();
  const mode: DesktopVoiceEngineMode = preferredEngine === "cloud"
    ? (hasCloudRecorder ? "cloud" : "native")
    : preferredEngine === "native"
      ? (hasNativeSpeech ? "native" : "cloud")
      : (hasNativeSpeech ? "native" : "cloud");
  const supported = mode === "native" ? hasNativeSpeech : hasCloudRecorder;

  const effectiveLocale = locale ?? appLocale;
  const [nativeListening, setNativeListening] = useState(false);
  const [nativeElapsedSec, setNativeElapsedSec] = useState(0);
  const [nativeLevels, setNativeLevels] = useState<number[]>(() => [...IDLE_VOICE_LEVELS]);
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [permissionKind, setPermissionKind] = useState<SystemPermissionKind | null>(null);
  const [lastInserted, setLastInserted] = useState<LastVoiceInsertSnapshot | null>(null);

  const activeSessionRef = useRef(false);
  const baseTextBeforeSessionRef = useRef("");
  const baseSelectionRef = useRef<TextSelectionRange | null>(null);
  const latestSpokenRef = useRef("");
  const webRecRef = useRef<WebSpeechRecognitionLike | null>(null);
  const nativeTimerRef = useRef<number | null>(null);
  const nativePulseRef = useRef<number | null>(null);
  const nativeStartedAtRef = useRef(0);
  const nativeLastSpeechAtRef = useRef(0);

  const onTextChangeRef = useRef(onTextChange);
  const getCurrentTextRef = useRef(getCurrentText);
  const getSelectionRangeRef = useRef(getSelectionRange);
  onTextChangeRef.current = onTextChange;
  getCurrentTextRef.current = getCurrentText;
  getSelectionRangeRef.current = getSelectionRange;

  const stopNativeVisuals = useCallback(() => {
    if (nativeTimerRef.current !== null) {
      window.clearInterval(nativeTimerRef.current);
      nativeTimerRef.current = null;
    }
    if (nativePulseRef.current !== null) {
      window.clearInterval(nativePulseRef.current);
      nativePulseRef.current = null;
    }
    setNativeElapsedSec(0);
    setNativeLevels([...IDLE_VOICE_LEVELS]);
  }, []);

  const startNativeVisuals = useCallback(() => {
    stopNativeVisuals();
    nativeStartedAtRef.current = Date.now();
    nativeLastSpeechAtRef.current = Date.now();
    let tick = 0;
    nativeTimerRef.current = window.setInterval(() => {
      setNativeElapsedSec(Math.floor((Date.now() - nativeStartedAtRef.current) / 1000));
    }, 250);
    nativePulseRef.current = window.setInterval(() => {
      tick += 1;
      const recentlySpoke = Date.now() - nativeLastSpeechAtRef.current < 900;
      const amp = recentlySpoke ? 0.58 : 0.34;
      const base = recentlySpoke ? 0.38 : 0.28;
      const next = Array.from({ length: DEFAULT_VOICE_LEVEL_BARS }, (_, idx) => {
        const centerWeight = 1 - Math.abs(idx - (DEFAULT_VOICE_LEVEL_BARS - 1) / 2) * 0.12;
        const val = base + Math.abs(Math.sin(tick * 0.55 + idx * 0.85)) * amp * centerWeight;
        return Number(Math.max(0.22, Math.min(0.96, val)).toFixed(2));
      });
      setNativeLevels(next);
    }, 90);
  }, [stopNativeVisuals]);

  const applySpokenToBase = useCallback((spoken: string) => {
    const clean = spoken.trim();
    latestSpokenRef.current = clean;
    if (!clean) return;
    nativeLastSpeechAtRef.current = Date.now();
    const res = insertTranscriptAtSelection(baseTextBeforeSessionRef.current, clean, baseSelectionRef.current);
    onTextChangeRef.current(res.nextText);
  }, []);

  const commitNativeUndoSnapshot = useCallback(() => {
    const spoken = latestSpokenRef.current.trim();
    if (spoken) {
      setLastInserted({
        insertedText: spoken,
        previousText: baseTextBeforeSessionRef.current,
        mergedText: getCurrentTextRef.current(),
        charCount: spoken.length,
      });
    }
    latestSpokenRef.current = "";
  }, []);

  const transcribeViaHost = useCallback(async (req: VoiceTranscriptionRequest): Promise<VoiceTranscriptionResult> => {
    return invoke<VoiceTranscriptionResult>("agent_workspace_rpc", {
      method: "cloud_transcribe_audio",
      args: {
        audioBase64: req.audioBase64,
        contentType: req.contentType,
        ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}),
        ...(req.language ? { language: req.language } : {}),
      },
    });
  }, []);

  const cloudVoice = useCloudVoiceRecorder({
    getCurrentText: () => getCurrentTextRef.current(),
    getSelectionRange: () => getSelectionRangeRef.current?.() ?? null,
    onTextChange: (next) => {
      onTextChangeRef.current(next);
    },
    transcribeAudio: hasCloudRecorder ? transcribeViaHost : undefined,
    onTranscribed: ({ spoken, previousText, mergedText }) => {
      setLastInserted({
        insertedText: spoken,
        previousText,
        mergedText,
        charCount: spoken.length,
      });
    },
  });

  useEffect(() => {
    if (!isTauri() || !hasNativeSpeech) return;
    let mounted = true;
    let unlisten: UnlistenFn | null = null;
    void listen<NativeVoiceEvent>("voice-dictation-event", ({ payload }) => {
      if (!mounted || !activeSessionRef.current) return;
      if (payload.text) {
        applySpokenToBase(payload.text);
      }
      if (payload.state === "listening") {
        setNativeListening(true);
        setNativeError(null);
        setPermissionKind(null);
      } else if (payload.state === "error") {
        activeSessionRef.current = false;
        setNativeListening(false);
        stopNativeVisuals();
        const msg = payload.error || tr("语音输入失败。", "Voice dictation failed.");
        setNativeError(msg);
        setPermissionKind(payload.permissionKind ?? detectSystemPermissionFromMessage(msg));
      } else {
        activeSessionRef.current = false;
        setNativeListening(false);
        stopNativeVisuals();
        commitNativeUndoSnapshot();
      }
    }).then((fn) => {
      if (mounted) unlisten = fn;
      else fn();
    });
    return () => {
      mounted = false;
      unlisten?.();
      stopNativeVisuals();
      if (activeSessionRef.current) {
        activeSessionRef.current = false;
        void invoke("voice_dictation_stop").catch(() => {});
      }
    };
  }, [applySpokenToBase, commitNativeUndoSnapshot, hasNativeSpeech, stopNativeVisuals]);

  const stopNative = useCallback(() => {
    const wasActive = activeSessionRef.current;
    activeSessionRef.current = false;
    setNativeListening(false);
    stopNativeVisuals();
    if (webRecRef.current) {
      try { webRecRef.current.stop(); } catch { /* ignore */ }
      webRecRef.current = null;
    }
    if (isTauri()) {
      void invoke("voice_dictation_stop").catch(() => {});
    }
    if (wasActive) {
      commitNativeUndoSnapshot();
    }
  }, [commitNativeUndoSnapshot, stopNativeVisuals]);

  const cancelNative = useCallback(() => {
    const wasActive = activeSessionRef.current;
    activeSessionRef.current = false;
    latestSpokenRef.current = "";
    setNativeListening(false);
    stopNativeVisuals();
    if (webRecRef.current) {
      try { webRecRef.current.stop(); } catch { /* ignore */ }
      webRecRef.current = null;
    }
    if (isTauri()) {
      void invoke("voice_dictation_stop").catch(() => {});
    }
    if (wasActive) {
      onTextChangeRef.current(baseTextBeforeSessionRef.current);
    }
  }, [stopNativeVisuals]);

  const startNative = useCallback(async () => {
    if (!hasNativeSpeech) return;
    setNativeError(null);
    setPermissionKind(null);
    setLastInserted(null);
    baseTextBeforeSessionRef.current = getCurrentTextRef.current();
    baseSelectionRef.current = getSelectionRangeRef.current?.() ?? null;
    latestSpokenRef.current = "";
    activeSessionRef.current = true;

    if (isTauri()) {
      try {
        setNativeListening(true);
        startNativeVisuals();
        await invoke("voice_dictation_start", { locale: effectiveLocale });
      } catch (failure) {
        activeSessionRef.current = false;
        setNativeListening(false);
        stopNativeVisuals();
        const msg = typeof failure === "string" ? failure : tr("无法启动语音输入。", "Unable to start voice dictation.");
        setNativeError(msg);
        setPermissionKind(detectSystemPermissionFromMessage(msg));
      }
      return;
    }

    const win = window as unknown as {
      SpeechRecognition?: new () => WebSpeechRecognitionLike;
      webkitSpeechRecognition?: new () => WebSpeechRecognitionLike;
    };
    const Ctor = win.SpeechRecognition ?? win.webkitSpeechRecognition;
    if (!Ctor) {
      activeSessionRef.current = false;
      setNativeError(tr("当前环境不支持语音输入。", "Voice dictation is not supported in this environment."));
      return;
    }
    try {
      const rec = new Ctor();
      rec.lang = effectiveLocale;
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (event) => {
        if (!activeSessionRef.current) return;
        let combined = "";
        for (let i = 0; i < event.results.length; i += 1) {
          combined += event.results[i]?.[0]?.transcript ?? "";
        }
        if (combined.trim()) {
          applySpokenToBase(combined);
        }
      };
      rec.onerror = (event) => {
        activeSessionRef.current = false;
        setNativeListening(false);
        stopNativeVisuals();
        setNativeError(
          event.error
            ? tr("语音识别出错：{error}", "Speech recognition error: {error}", { error: event.error })
            : tr("语音识别出错。", "Speech recognition error."),
        );
      };
      rec.onend = () => {
        const wasActive = activeSessionRef.current;
        activeSessionRef.current = false;
        setNativeListening(false);
        stopNativeVisuals();
        webRecRef.current = null;
        if (wasActive) commitNativeUndoSnapshot();
      };
      webRecRef.current = rec;
      setNativeListening(true);
      startNativeVisuals();
      rec.start();
    } catch {
      activeSessionRef.current = false;
      setNativeListening(false);
      stopNativeVisuals();
      setNativeError(tr("无法启动浏览器语音输入。", "Unable to start browser voice dictation."));
    }
  }, [applySpokenToBase, commitNativeUndoSnapshot, effectiveLocale, hasNativeSpeech, startNativeVisuals, stopNativeVisuals]);

  const start = useCallback(async () => {
    if (!supported) return;
    if (mode === "cloud") {
      setLastInserted(null);
      baseTextBeforeSessionRef.current = getCurrentTextRef.current();
      await cloudVoice.start();
      return;
    }
    await startNative();
  }, [cloudVoice, mode, startNative, supported]);

  const stop = useCallback(() => {
    if (mode === "cloud") {
      cloudVoice.stop();
      return;
    }
    stopNative();
  }, [cloudVoice, mode, stopNative]);

  const cancel = useCallback(() => {
    if (mode === "cloud") {
      cloudVoice.cancel();
      return;
    }
    cancelNative();
  }, [cancelNative, cloudVoice, mode]);

  const listening = mode === "cloud" ? cloudVoice.isRecording : nativeListening;
  const phase: DesktopVoicePhase = useMemo(() => {
    if (mode === "cloud") {
      if (cloudVoice.phase === "recording") return "listening";
      return cloudVoice.phase;
    }
    return nativeListening ? "listening" : "idle";
  }, [cloudVoice.phase, mode, nativeListening]);

  const toggle = useCallback(() => {
    if (listening) {
      stop();
    } else {
      void start();
    }
  }, [listening, start, stop]);

  const clearError = useCallback(() => {
    setNativeError(null);
    setPermissionKind(null);
    if (mode === "cloud" && cloudVoice.isFailed) {
      cloudVoice.discardFailedAudio();
    }
  }, [cloudVoice, mode]);

  const undoLastInsert = useCallback(() => {
    if (!lastInserted) return;
    if (getCurrentTextRef.current() === lastInserted.mergedText) {
      onTextChangeRef.current(lastInserted.previousText);
    }
    setLastInserted(null);
  }, [lastInserted]);

  // Hide the undo bar automatically if the draft has been edited or cleared since insertion.
  const currentDraft = getCurrentText();
  const activeLastInserted = lastInserted && currentDraft === lastInserted.mergedText ? lastInserted : null;

  const clearLastInserted = useCallback(() => {
    setLastInserted(null);
  }, []);

  const error = mode === "cloud" ? cloudVoice.lastError : nativeError;
  const elapsedSec = mode === "cloud" ? cloudVoice.elapsedSec : nativeElapsedSec;
  const levels = mode === "cloud" ? cloudVoice.levels : nativeLevels;

  return {
    supported,
    mode,
    phase,
    listening,
    isTranscribing: mode === "cloud" && cloudVoice.isTranscribing,
    isRequestingMic: mode === "cloud" && cloudVoice.isRequestingMic,
    hasRetryableAudio: mode === "cloud" && cloudVoice.hasRetryableAudio,
    elapsedSec,
    remainingSec: mode === "cloud" ? cloudVoice.remainingSec : 0,
    isNearLimit: mode === "cloud" && cloudVoice.isNearLimit,
    formattedDuration: formatVoiceDuration(elapsedSec),
    levels,
    error,
    permissionKind,
    lastInserted: activeLastInserted,
    start,
    stop,
    cancel,
    toggle,
    clearError,
    retryTranscribe: cloudVoice.retryTranscribe,
    discardFailedAudio: cloudVoice.discardFailedAudio,
    undoLastInsert,
    clearLastInserted,
  };
}
