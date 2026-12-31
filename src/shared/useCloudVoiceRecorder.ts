import { useCallback, useEffect, useRef, useState } from "react";
import { tr, useI18n } from "./i18n.ts";
import {
  blobToBase64,
  createAudioLevelMeter,
  formatVoiceDuration,
  IDLE_VOICE_LEVELS,
  insertTranscriptAtSelection,
  isCloudVoiceSupported,
  normalizeVoiceErrorMessage,
  pickSupportedAudioMimeType,
  type AudioLevelMeterHandle,
  type InsertTranscriptResult,
  type TextSelectionRange,
  type VoiceTranscriptionRequest,
  type VoiceTranscriptionResult,
} from "./voice-audio.ts";

export type CloudVoicePhase = "idle" | "requesting_mic" | "recording" | "transcribing" | "failed";

const MIN_RECORDING_MS = 400;
const DEFAULT_MAX_DURATION_SEC = 120;
const WARNING_THRESHOLD_SEC = 15;

interface PendingAudioSnapshot {
  blob: Blob;
  mimeType: string;
  durationSec: number;
  selection: TextSelectionRange | null;
}

export interface UseCloudVoiceRecorderOptions {
  getCurrentText: () => string;
  getSelectionRange?: () => TextSelectionRange | null;
  onTextChange: (nextText: string) => void;
  transcribeAudio?: (
    req: VoiceTranscriptionRequest,
    options?: { signal?: AbortSignal },
  ) => Promise<VoiceTranscriptionResult>;
  onNotice?: (message: string, tone?: "error" | "info" | "ok") => void;
  onTranscribed?: (result: {
    spoken: string;
    previousText: string;
    mergedText: string;
    insertStart: number;
    insertEnd: number;
    autoSend: boolean;
  }) => void;
  disabled?: boolean;
  maxDurationSec?: number;
}

export function useCloudVoiceRecorder({
  getCurrentText,
  getSelectionRange,
  onTextChange,
  transcribeAudio,
  onNotice,
  onTranscribed,
  disabled = false,
  maxDurationSec = DEFAULT_MAX_DURATION_SEC,
}: UseCloudVoiceRecorderOptions) {
  const { locale } = useI18n();
  const supported = isCloudVoiceSupported() && Boolean(transcribeAudio);
  const [phase, setPhase] = useState<CloudVoicePhase>("idle");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [levels, setLevels] = useState<number[]>(() => [...IDLE_VOICE_LEVELS]);
  const [lastError, setLastError] = useState<string | null>(null);
  const [failedDurationSec, setFailedDurationSec] = useState(0);

  const mountedRef = useRef(true);
  const phaseRef = useRef<CloudVoicePhase>("idle");
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const meterRef = useRef<AudioLevelMeterHandle | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef(0);
  const cancelledRef = useRef(false);
  const micRequestRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const mimeTypeRef = useRef("");
  const pendingAutoSendRef = useRef(false);
  const savedSelectionRef = useRef<TextSelectionRange | null>(null);
  const retryableAudioRef = useRef<PendingAudioSnapshot | null>(null);
  const transcribeSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const updatePhase = useCallback((next: CloudVoicePhase) => {
    phaseRef.current = next;
    if (mountedRef.current) setPhase(next);
  }, []);

  const getCurrentTextRef = useRef(getCurrentText);
  const getSelectionRangeRef = useRef(getSelectionRange);
  const onTextChangeRef = useRef(onTextChange);
  const transcribeRef = useRef(transcribeAudio);
  const onNoticeRef = useRef(onNotice);
  const onTranscribedRef = useRef(onTranscribed);
  getCurrentTextRef.current = getCurrentText;
  getSelectionRangeRef.current = getSelectionRange;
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

  const stopMeter = useCallback(() => {
    if (meterRef.current) {
      meterRef.current.stop();
      meterRef.current = null;
    }
  }, []);

  const releaseStream = useCallback(() => {
    stopMeter();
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
  }, [stopMeter]);

  const abortInFlightTranscribe = useCallback(() => {
    transcribeSeqRef.current += 1;
    if (abortControllerRef.current) {
      try {
        abortControllerRef.current.abort();
      } catch {
        // ignore
      }
      abortControllerRef.current = null;
    }
  }, []);

  const runTranscribe = useCallback(async (snapshot: PendingAudioSnapshot, autoSend: boolean) => {
    const transcribe = transcribeRef.current;
    if (!transcribe) return;

    abortInFlightTranscribe();
    const seq = transcribeSeqRef.current;
    const controller = new AbortController();
    abortControllerRef.current = controller;

    if (mountedRef.current) {
      updatePhase("transcribing");
      setLastError(null);
      setElapsedSec(snapshot.durationSec);
    }

    try {
      const audioBase64 = await blobToBase64(snapshot.blob);
      if (!mountedRef.current || seq !== transcribeSeqRef.current) return;

      const result = await transcribe(
        {
          audioBase64,
          contentType: snapshot.mimeType,
          durationSec: snapshot.durationSec,
          language: locale,
        },
        { signal: controller.signal },
      );

      if (!mountedRef.current || seq !== transcribeSeqRef.current) return;
      abortControllerRef.current = null;

      const spoken = result.text?.trim() ?? "";
      if (!spoken) {
        retryableAudioRef.current = null;
        setFailedDurationSec(0);
        updatePhase("idle");
        setElapsedSec(0);
        onNoticeRef.current?.(tr("未识别到清晰语音，请重试。", "No speech detected. Please try again."), "info");
        return;
      }

      retryableAudioRef.current = null;
      setFailedDurationSec(0);
      const previousText = getCurrentTextRef.current();
      const inserted: InsertTranscriptResult = insertTranscriptAtSelection(
        previousText,
        spoken,
        snapshot.selection,
      );
      // Always persist the transcript to draft first so autoSend failures never lose spoken text.
      onTextChangeRef.current(inserted.nextText);
      updatePhase("idle");
      setElapsedSec(0);
      onTranscribedRef.current?.({
        spoken,
        previousText,
        mergedText: inserted.nextText,
        insertStart: inserted.insertStart,
        insertEnd: inserted.insertEnd,
        autoSend,
      });
    } catch (err) {
      if (!mountedRef.current || seq !== transcribeSeqRef.current) return;
      abortControllerRef.current = null;
      if (err && typeof err === "object" && "name" in err && (err as { name?: string }).name === "AbortError") {
        updatePhase(retryableAudioRef.current ? "failed" : "idle");
        setElapsedSec(0);
        return;
      }
      const message = normalizeVoiceErrorMessage(err);
      retryableAudioRef.current = snapshot;
      setFailedDurationSec(snapshot.durationSec);
      setLastError(message);
      updatePhase("failed");
      onNoticeRef.current?.(message, "error");
    }
  }, [abortInFlightTranscribe, locale, updatePhase]);

  const stopRecording = useCallback((options?: { autoSend?: boolean }) => {
    if (options?.autoSend !== undefined) {
      pendingAutoSendRef.current = options.autoSend;
    }
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === "inactive") {
      // User released before getUserMedia resolved -> cancel mic acquisition cleanly.
      if (phaseRef.current === "requesting_mic") {
        cancelledRef.current = true;
        micRequestRef.current += 1;
        pendingAutoSendRef.current = false;
        updatePhase("idle");
        setElapsedSec(0);
      }
      return;
    }
    stopTimer();
    try {
      recorder.stop();
    } catch {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstop = null;
      releaseStream();
      recorderRef.current = null;
      updatePhase("idle");
      if (mountedRef.current) {
        setElapsedSec(0);
      }
    }
  }, [releaseStream, stopTimer, updatePhase]);

  const cancel = useCallback(() => {
    micRequestRef.current += 1;
    cancelledRef.current = true;
    pendingAutoSendRef.current = false;
    abortInFlightTranscribe();
    stopTimer();
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstop = null;
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          // ignore
        }
      }
    }
    releaseStream();
    chunksRef.current = [];
    updatePhase(retryableAudioRef.current ? "failed" : "idle");
    if (mountedRef.current) {
      setElapsedSec(0);
    }
  }, [abortInFlightTranscribe, releaseStream, stopTimer, updatePhase]);

  const discardFailedAudio = useCallback(() => {
    retryableAudioRef.current = null;
    setFailedDurationSec(0);
    setLastError(null);
    updatePhase("idle");
    setElapsedSec(0);
  }, [updatePhase]);

  const retryTranscribe = useCallback((options?: { autoSend?: boolean }) => {
    const snapshot = retryableAudioRef.current;
    if (!snapshot || phaseRef.current === "recording" || phaseRef.current === "transcribing") return;
    void runTranscribe(snapshot, Boolean(options?.autoSend));
  }, [runTranscribe]);

  const start = useCallback(async (options?: { autoSendOnComplete?: boolean }) => {
    if (!supported || disabled) return;
    if (phaseRef.current !== "idle" && phaseRef.current !== "failed") return;
    const transcribe = transcribeRef.current;
    if (!transcribe) return;

    // Starting a new recording supersedes any previous failed audio snapshot.
    retryableAudioRef.current = null;
    setFailedDurationSec(0);
    setLastError(null);
    cancelledRef.current = false;
    pendingAutoSendRef.current = Boolean(options?.autoSendOnComplete);
    savedSelectionRef.current = getSelectionRangeRef.current?.() ?? null;
    chunksRef.current = [];
    const micRequest = ++micRequestRef.current;
    updatePhase("requesting_mic");
    setElapsedSec(0);
    setLevels([...IDLE_VOICE_LEVELS]);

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
      if (micRequest !== micRequestRef.current || !mountedRef.current) return;
      updatePhase("idle");
      onNoticeRef.current?.(normalizeVoiceErrorMessage(err), "error");
      return;
    }

    if (micRequest !== micRequestRef.current || !mountedRef.current) {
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
        updatePhase("idle");
        if (mountedRef.current) {
          onNoticeRef.current?.(normalizeVoiceErrorMessage(err), "error");
        }
        return;
      }
    }

    mimeTypeRef.current = recorder.mimeType || chosenMime || "audio/webm";
    recorderRef.current = recorder;

    recorder.ondataavailable = (ev) => {
      if (recorderRef.current !== recorder) return;
      if (ev.data && ev.data.size > 0) {
        chunksRef.current.push(ev.data);
      }
    };

    recorder.onerror = () => {
      if (recorderRef.current !== recorder) return;
      cancelledRef.current = true;
      stopTimer();
      releaseStream();
      recorderRef.current = null;
      chunksRef.current = [];
      updatePhase("idle");
      if (mountedRef.current) {
        setElapsedSec(0);
        onNoticeRef.current?.(tr("录音异常中断，请重试。", "Recording interrupted. Please try again."), "error");
      }
    };

    recorder.onstop = () => {
      if (recorderRef.current !== recorder) return;
      stopTimer();
      releaseStream();
      recorderRef.current = null;
      const recordedChunks = chunksRef.current;
      chunksRef.current = [];

      if (cancelledRef.current || !mountedRef.current) {
        updatePhase("idle");
        if (mountedRef.current) {
          setElapsedSec(0);
        }
        return;
      }

      const elapsedMs = Date.now() - startedAtRef.current;
      const mimeType = mimeTypeRef.current || recordedChunks[0]?.type || "audio/webm";
      const blob = new Blob(recordedChunks, { type: mimeType });

      if (elapsedMs < MIN_RECORDING_MS || blob.size < 64) {
        updatePhase("idle");
        setElapsedSec(0);
        onNoticeRef.current?.(tr("说话时间太短，请重试。", "Recording too short. Please try again."), "info");
        return;
      }

      const durationSec = Math.max(1, Math.min(maxDurationSec, Math.ceil(elapsedMs / 1000)));
      const snapshot: PendingAudioSnapshot = {
        blob,
        mimeType,
        durationSec,
        selection: savedSelectionRef.current,
      };
      const autoSend = pendingAutoSendRef.current;
      pendingAutoSendRef.current = false;
      void runTranscribe(snapshot, autoSend);
    };

    startedAtRef.current = Date.now();
    try {
      recorder.start(250);
    } catch (err) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstop = null;
      recorderRef.current = null;
      releaseStream();
      updatePhase("idle");
      if (mountedRef.current) {
        onNoticeRef.current?.(normalizeVoiceErrorMessage(err), "error");
      }
      return;
    }

    updatePhase("recording");
    meterRef.current = createAudioLevelMeter(stream, (nextLevels) => {
      if (mountedRef.current) setLevels(nextLevels);
    });
    timerRef.current = window.setInterval(() => {
      const secs = Math.floor((Date.now() - startedAtRef.current) / 1000);
      if (mountedRef.current) setElapsedSec(secs);
      if (secs >= maxDurationSec) {
        stopRecording();
      }
    }, 250);
  }, [disabled, maxDurationSec, releaseStream, runTranscribe, stopRecording, stopTimer, supported, updatePhase]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      micRequestRef.current += 1;
      cancelledRef.current = true;
      abortInFlightTranscribe();
      stopTimer();
      const recorder = recorderRef.current;
      recorderRef.current = null;
      if (recorder) {
        recorder.ondataavailable = null;
        recorder.onerror = null;
        recorder.onstop = null;
        if (recorder.state !== "inactive") {
          try {
            recorder.stop();
          } catch {
            // ignore
          }
        }
      }
      releaseStream();
    };
  }, [abortInFlightTranscribe, releaseStream, stopTimer]);

  const remainingSec = Math.max(0, maxDurationSec - elapsedSec);
  const isNearLimit = phase === "recording" && remainingSec <= WARNING_THRESHOLD_SEC;

  return {
    supported,
    phase,
    elapsedSec,
    remainingSec,
    isNearLimit,
    formattedDuration: formatVoiceDuration(elapsedSec),
    levels,
    lastError,
    failedDurationSec,
    hasRetryableAudio: phase === "failed" && Boolean(retryableAudioRef.current),
    isRecording: phase === "recording",
    isTranscribing: phase === "transcribing",
    isRequestingMic: phase === "requesting_mic",
    isFailed: phase === "failed",
    isBusy: phase === "requesting_mic" || phase === "recording" || phase === "transcribing",
    start,
    stop: stopRecording,
    cancel,
    retryTranscribe,
    discardFailedAudio,
  };
}
