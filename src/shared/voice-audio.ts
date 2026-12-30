import { tr } from "./i18n.ts";

export interface VoiceTranscriptionRequest {
  audioBase64: string;
  contentType: string;
  durationSec?: number;
  language?: string;
}

export interface VoiceTranscriptionResult {
  text: string;
  model?: string;
  durationSec?: number;
}

export interface TextSelectionRange {
  start: number;
  end: number;
}

export interface InsertTranscriptResult {
  nextText: string;
  insertStart: number;
  insertEnd: number;
  insertedText: string;
}

const PREFERRED_AUDIO_MIMES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
  "audio/ogg",
] as const;

export const DEFAULT_VOICE_LEVEL_BARS = 9;
export const IDLE_VOICE_LEVELS: readonly number[] = Object.freeze(
  Array.from({ length: DEFAULT_VOICE_LEVEL_BARS }, () => 0.16),
);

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

function needsLatinBoundarySpace(left: string, right: string): boolean {
  return /[a-zA-Z0-9]$/.test(left) && /^[a-zA-Z0-9]/.test(right);
}

export function mergeTranscriptIntoDraft(existing: string, spoken: string): string {
  const clean = spoken.trim();
  const prefix = existing.trimEnd();
  if (!clean) return existing;
  if (!prefix) return clean;
  const needsSpace = needsLatinBoundarySpace(prefix, clean);
  return `${prefix}${needsSpace ? " " : ""}${clean}`;
}

export function insertTranscriptAtSelection(
  existing: string,
  spoken: string,
  selection?: TextSelectionRange | null,
): InsertTranscriptResult {
  const clean = spoken.trim();
  if (!clean) {
    const end = existing.length;
    return { nextText: existing, insertStart: end, insertEnd: end, insertedText: "" };
  }
  if (!selection) {
    const nextText = mergeTranscriptIntoDraft(existing, clean);
    const prefix = existing.trimEnd();
    const insertStart = prefix ? (prefix.length + (needsLatinBoundarySpace(prefix, clean) ? 1 : 0)) : 0;
    return {
      nextText,
      insertStart,
      insertEnd: insertStart + clean.length,
      insertedText: clean,
    };
  }

  const clampedStart = Math.max(0, Math.min(existing.length, selection.start));
  const clampedEnd = Math.max(clampedStart, Math.min(existing.length, selection.end));
  const before = existing.slice(0, clampedStart);
  const after = existing.slice(clampedEnd);

  const leadingSpace = before.length > 0 && !/\s$/.test(before) && needsLatinBoundarySpace(before, clean) ? " " : "";
  const trailingSpace = after.length > 0 && !/^\s/.test(after) && needsLatinBoundarySpace(clean, after) ? " " : "";
  const insertStart = before.length + leadingSpace.length;
  const insertEnd = insertStart + clean.length;

  return {
    nextText: `${before}${leadingSpace}${clean}${trailingSpace}${after}`,
    insertStart,
    insertEnd,
    insertedText: clean,
  };
}

export function formatVoiceDuration(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function normalizeVoiceErrorMessage(err: unknown): string {
  if (err && typeof err === "object") {
    const name = "name" in err ? String((err as { name?: unknown }).name ?? "") : "";
    if (name === "CloudApiError" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
      return (err as { message: string }).message;
    }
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

export async function blobToBase64(blob: Blob): Promise<string> {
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

export interface AudioLevelMeterHandle {
  stop: () => void;
}

export type HoldVoiceGestureZone = "transcribe" | "cancel" | "send";

export const VOICE_HOLD_CANCEL_SWIPE_Y = -44;
export const VOICE_HOLD_SEND_SWIPE_X = 48;

export function resolveHoldGestureZone(
  dx: number,
  dy: number,
  canAutoSend: boolean,
): HoldVoiceGestureZone {
  if (dy <= VOICE_HOLD_CANCEL_SWIPE_Y) return "cancel";
  if (canAutoSend && dx >= VOICE_HOLD_SEND_SWIPE_X) return "send";
  return "transcribe";
}

/**
 * Lightweight Web Audio AnalyserNode level sampler for real-time voice bars.
 * Safely degrades to subtle ambient levels if AudioContext is unavailable.
 */
export function createAudioLevelMeter(
  stream: MediaStream,
  onLevels: (levels: number[]) => void,
  barCount = DEFAULT_VOICE_LEVEL_BARS,
): AudioLevelMeterHandle {
  if (typeof window === "undefined") {
    return { stop: () => {} };
  }

  const AudioCtx = window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;

  if (!AudioCtx) {
    let tick = 0;
    const id = window.setInterval(() => {
      tick += 1;
      const next = Array.from({ length: barCount }, (_, idx) => {
        const wave = Math.sin(tick * 0.55 + idx * 0.85) * 0.24 + 0.36;
        return Number(Math.max(0.16, Math.min(0.85, wave)).toFixed(2));
      });
      onLevels(next);
    }, 85);
    return {
      stop: () => {
        window.clearInterval(id);
        onLevels([...IDLE_VOICE_LEVELS]);
      },
    };
  }

  let ctx: AudioContext | null = null;
  let timerId: number | null = null;
  let stopped = false;

  try {
    ctx = new AudioCtx();
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 128;
    analyser.smoothingTimeConstant = 0.72;
    source.connect(analyser);

    const data = new Uint8Array(analyser.frequencyBinCount);
    const prev = Array.from({ length: barCount }, () => 0.16);

    timerId = window.setInterval(() => {
      if (stopped) return;
      analyser.getByteFrequencyData(data);
      // Sample voice-relevant lower-mid frequency bins and arrange symmetrically
      const usableBins = Math.min(data.length, 32);
      const step = Math.max(1, Math.floor(usableBins / barCount));
      const next = Array.from({ length: barCount }, (_, i) => {
        // Center-weighted bin lookup for natural symmetric waveform
        const centerDist = Math.abs(i - (barCount - 1) / 2);
        const binIdx = Math.min(usableBins - 1, Math.floor(centerDist * step * 1.4) + 1);
        const raw = (data[binIdx] ?? 0) / 255;
        const boosted = Math.min(1, Math.pow(raw, 0.78) * 1.35);
        const smoothed = prev[i] * 0.38 + Math.max(0.16, boosted) * 0.62;
        prev[i] = smoothed;
        return Number(smoothed.toFixed(2));
      });
      onLevels(next);
    }, 65);
  } catch {
    if (ctx) {
      void ctx.close().catch(() => {});
      ctx = null;
    }
  }

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
      if (ctx) {
        const toClose = ctx;
        ctx = null;
        void toClose.close().catch(() => {});
      }
      onLevels([...IDLE_VOICE_LEVELS]);
    },
  };
}
