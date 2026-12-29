import { useCallback, useEffect, useRef, useState } from "react";
import { tr, useI18n } from "../../shared/i18n.ts";
import {
  CloudApiError,
  type CloudTranscriptionRequest,
  type CloudTranscriptionResult,
} from "../cloud-bridge.ts";

export type MobileVoicePhase = "idle" | "requesting_mic" | "recording" | "transcribing";

const PREFERRED_AUDIO_MIMES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
  "audio/ogg",
] as const;

const MIN_RECORDING_MS = 400;
const DEFAULT_MAX_DURATION_SEC = 120;

export function pickSupportedAudioMimeType(
  isTypeSupported?: (mime: string) => boolean,
): string {
  const check = isTypeSupported
    ?? (typeof MediaRecorder !== "undefined" && typeof MediaRecorder.isTypeSupported === "function"
      ? (mime: string) => MediaRecorder.isTypeSupported(mime)
      : undefined);
  if (!check) return "";
  for (const mime of PREFERRED_AUDIO_MIMES) {
    try {
      if (check(mime)) return mime;
    } catch {
      // Ignore browser-specific exceptions when probing codecs.
    }
  }
  return "";
}

export function mergeTranscriptIntoDraft(existing: string, spoken: string): string {
  const clean = spoken.trim();
  const prefix = existing.trimEnd();
  if (!clean) return existing;
  if (!prefix) return clean;
  const needsSpace = /[a-zA-Z0-9]$/.test(prefix) && /^[a-zA-Z0-9]/.test(clean);
  return `${prefix}${needsSpace ? " " : ""}${clean}`;
}

export function formatVoiceDuration(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function normalizeVoiceErrorMessage(err: unknown): string {
  if (err instanceof CloudApiError) {
    return err.message;
  }
  if (err && typeof err === "object") {
    const name = "name" in err ? String((err as { name?: unknown }).name ?? "") : "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
      return tr(
        "未获得麦克风权限，请在浏览器或系统设置中允许访问麦克风。",
        "Microphone permission denied. Please allow microphone access in browser or system settings.",
      );
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      return tr("未检测到可用的麦克风设备。", "No microphone found on this device.");
    }
    if (name === "NotReadableError" || name === "TrackStartError") {
      return tr("麦克风正被其他应用占用，请稍后重试。", "Microphone is in use by another app. Please try again.");
    }
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim();
  }
  return tr("语音转文字失败，请重试。", "Voice transcription failed. Please try again.");
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function isCloudVoiceSupported(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  return Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== "undefined";
}

export function useMobileCloudVoice({
  getCurrentText,
  onTextChange,
  transcribeAudio,
  onNotice,
  onTranscribed,
  disabled = false,
  maxDurationSec = DEFAULT_MAX_DURATION_SEC,
}: {
  getCurrentText: () => string;
  onTextChange: (nextText: string) => void;
  transcribeAudio?: (req: CloudTranscriptionRequest) => Promise<CloudTranscriptionResult>;
  onNotice?: (message: string, tone?: "error" | "info" | "ok") => void;
  onTranscribed?: (text: string) => void;
  disabled?: boolean;
  maxDurationSec?: number;
}) {
  const { locale } = useI18n();
  const supported = isCloudVoiceSupported() && Boolean(transcribeAudio);
  const [phase, setPhase] = useState<MobileVoicePhase>("idle");
  const [elapsedSec, setElapsedSec] = useState(0);

  const mountedRef = useRef(true);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef(0);
  const cancelledRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const mimeTypeRef = useRef("");

  const getCurrentTextRef = useRef(getCurrentText);
  const onTextChangeRef = useRef(onTextChange);
  const transcribeRef = useRef(transcribeAudio);
  const onNoticeRef = useRef(onNotice);
  const onTranscribedRef = useRef(onTranscribed);
  getCurrentTextRef.current = getCurrentText;
  onTextChangeRef.current = onTextChange;
  transcribeRef.current = transcribeAudio;
  onNoticeRef.current = onNotice;
  onTranscribedRef.current = onTranscribed;

  const stopTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const releaseStream = useCallback(() => {
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
  }, []);

  const stopRecording = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === "inactive") return;
    stopTimer();
    try {
      recorder.stop();
    } catch {
      releaseStream();
      recorderRef.current = null;
      if (mountedRef.current) {
        setPhase("idle");
        setElapsedSec(0);
      }
    }
  }, [releaseStream, stopTimer]);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    stopTimer();
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // ignore
      }
    }
    releaseStream();
    chunksRef.current = [];
    if (mountedRef.current) {
      setPhase("idle");
      setElapsedSec(0);
    }
  }, [releaseStream, stopTimer]);

  const start = useCallback(async () => {
    if (!supported || disabled || phase !== "idle") return;
    const transcribe = transcribeRef.current;
    if (!transcribe) return;

    cancelledRef.current = false;
    chunksRef.current = [];
    setPhase("requesting_mic");
    setElapsedSec(0);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      if (mountedRef.current) {
        setPhase("idle");
        onNoticeRef.current?.(normalizeVoiceErrorMessage(err), "error");
      }
      return;
    }

    if (!mountedRef.current || cancelledRef.current) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }

    streamRef.current = stream;
    const chosenMime = pickSupportedAudioMimeType();
    let recorder: MediaRecorder;
    try {
      recorder = chosenMime
        ? new MediaRecorder(stream, { mimeType: chosenMime })
        : new MediaRecorder(stream);
    } catch {
      try {
        recorder = new MediaRecorder(stream);
      } catch (err) {
        releaseStream();
        if (mountedRef.current) {
          setPhase("idle");
          onNoticeRef.current?.(normalizeVoiceErrorMessage(err), "error");
        }
        return;
      }
    }

    mimeTypeRef.current = recorder.mimeType || chosenMime || "audio/webm";
    recorderRef.current = recorder;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        chunksRef.current.push(ev.data);
      }
    };

    recorder.onerror = () => {
      cancelledRef.current = true;
      stopTimer();
      releaseStream();
      recorderRef.current = null;
      chunksRef.current = [];
      if (mountedRef.current) {
        setPhase("idle");
        setElapsedSec(0);
        onNoticeRef.current?.(tr("录音异常中断，请重试。", "Recording interrupted. Please try again."), "error");
      }
    };

    recorder.onstop = () => {
      stopTimer();
      releaseStream();
      recorderRef.current = null;
      const recordedChunks = chunksRef.current;
      chunksRef.current = [];

      if (cancelledRef.current || !mountedRef.current) {
        if (mountedRef.current) {
          setPhase("idle");
          setElapsedSec(0);
        }
        return;
      }

      const elapsedMs = Date.now() - startedAtRef.current;
      const mimeType = mimeTypeRef.current || recordedChunks[0]?.type || "audio/webm";
      const blob = new Blob(recordedChunks, { type: mimeType });

      if (elapsedMs < MIN_RECORDING_MS || blob.size < 64) {
        setPhase("idle");
        setElapsedSec(0);
        onNoticeRef.current?.(tr("说话时间太短，请重试。", "Recording too short. Please try again."), "info");
        return;
      }

      setPhase("transcribing");
      void (async () => {
        try {
          const audioBase64 = await blobToBase64(blob);
          const durationSec = Math.max(1, Math.min(maxDurationSec, Math.ceil(elapsedMs / 1000)));
          const result = await transcribe({
            audioBase64,
            contentType: mimeType,
            durationSec,
            language: locale,
          });
          if (!mountedRef.current) return;
          const spoken = result.text?.trim() ?? "";
          if (!spoken) {
            onNoticeRef.current?.(tr("未识别到清晰语音，请重试。", "No speech detected. Please try again."), "info");
            return;
          }
          const merged = mergeTranscriptIntoDraft(getCurrentTextRef.current(), spoken);
          onTextChangeRef.current(merged);
          onTranscribedRef.current?.(spoken);
        } catch (err) {
          if (mountedRef.current) {
            onNoticeRef.current?.(normalizeVoiceErrorMessage(err), "error");
          }
        } finally {
          if (mountedRef.current) {
            setPhase("idle");
            setElapsedSec(0);
          }
        }
      })();
    };

    startedAtRef.current = Date.now();
    setPhase("recording");
    recorder.start(250);
    timerRef.current = window.setInterval(() => {
      const secs = Math.floor((Date.now() - startedAtRef.current) / 1000);
      if (mountedRef.current) setElapsedSec(secs);
      if (secs >= maxDurationSec) {
        stopRecording();
      }
    }, 250);
  }, [disabled, locale, maxDurationSec, phase, releaseStream, stopRecording, stopTimer, supported]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelledRef.current = true;
      stopTimer();
      const recorder = recorderRef.current;
      recorderRef.current = null;
      if (recorder && recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // ignore
        }
      }
      releaseStream();
    };
  }, [releaseStream, stopTimer]);

  return {
    supported,
    phase,
    elapsedSec,
    formattedDuration: formatVoiceDuration(elapsedSec),
    isRecording: phase === "recording",
    isTranscribing: phase === "transcribing",
    isRequestingMic: phase === "requesting_mic",
    isBusy: phase !== "idle",
    start,
    stop: stopRecording,
    cancel,
  };
}
