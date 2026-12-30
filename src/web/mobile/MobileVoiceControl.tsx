import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useI18n } from "../../shared/i18n.ts";
import type { CloudVoicePhase } from "../../shared/useCloudVoiceRecorder.ts";
import { resolveHoldGestureZone, type HoldVoiceGestureZone } from "../../shared/voice-audio.ts";

export { resolveHoldGestureZone, type HoldVoiceGestureZone };

const LONG_PRESS_MS = 220;

export interface MobileVoiceController {
  supported: boolean;
  phase: CloudVoicePhase;
  elapsedSec: number;
  remainingSec: number;
  isNearLimit: boolean;
  formattedDuration: string;
  levels: number[];
  lastError: string | null;
  failedDurationSec: number;
  hasRetryableAudio: boolean;
  isRecording: boolean;
  isTranscribing: boolean;
  isRequestingMic: boolean;
  isFailed: boolean;
  isBusy: boolean;
  start: (options?: { autoSendOnComplete?: boolean }) => Promise<void>;
  stop: (options?: { autoSend?: boolean }) => void;
  cancel: () => void;
  retryTranscribe: (options?: { autoSend?: boolean }) => void;
  discardFailedAudio: () => void;
}

function MicGlyph() {
  return (
    <svg width="17" height="17" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="6.5" y="2.5" width="5" height="8" rx="2.5" />
      <path d="M4 8.75a5 5 0 0 0 10 0M9 13.75v2M6.5 15.75h5" />
    </svg>
  );
}

function SendUpGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
    </svg>
  );
}

export function MobileVoiceWave({
  levels,
  tone = "accent",
}: {
  levels: readonly number[];
  tone?: "accent" | "danger" | "inverse";
}) {
  return (
    <span className={`m-voice-wave is-${tone}`} aria-hidden="true">
      {levels.map((lv, idx) => (
        <i
          key={idx}
          style={{ height: `${Math.round(Math.max(0.16, Math.min(1, lv)) * 18)}px` }}
        />
      ))}
    </span>
  );
}

export function MobileVoiceHoldOverlay({
  active,
  zone,
  levels,
  formattedDuration,
  remainingSec,
  isNearLimit,
  canAutoSend,
}: {
  active: boolean;
  zone: HoldVoiceGestureZone;
  levels: readonly number[];
  formattedDuration: string;
  remainingSec: number;
  isNearLimit: boolean;
  canAutoSend: boolean;
}) {
  const { tr } = useI18n();
  if (!active) return null;

  return (
    <div className="m-voice-hold-overlay" role="status" aria-live="polite">
      <div className={`m-voice-hold-pill is-zone-${zone}`}>
        <MobileVoiceWave levels={levels} tone="inverse" />
        <span className="m-voice-hold-timer">
          {isNearLimit
            ? tr("还剩 {s}s", "{s}s left", { s: remainingSec })
            : formattedDuration}
        </span>
      </div>
      <div className={`m-voice-hold-zones${canAutoSend ? "" : " is-two-col"}`}>
        <div className={`m-voice-hold-zone is-cancel${zone === "cancel" ? " is-active" : ""}`}>
          <strong>{tr("↑ 上滑", "↑ Slide up")}</strong>
          <span>{tr("取消", "Cancel")}</span>
        </div>
        <div className={`m-voice-hold-zone is-transcribe${zone === "transcribe" ? " is-active" : ""}`}>
          <strong>{tr("松手默认", "Release")}</strong>
          <span>{tr("转文字", "To text")}</span>
        </div>
        {canAutoSend && (
          <div className={`m-voice-hold-zone is-send${zone === "send" ? " is-active" : ""}`}>
            <strong>{tr("→ 右滑", "→ Slide right")}</strong>
            <span>{tr("直接发", "Send now")}</span>
          </div>
        )}
      </div>
    </div>
  );
}

export function MobileVoiceTriggerButton({
  voice,
  disabled = false,
  canAutoSend = false,
  className = "m-composer-voice-btn",
  onHoldStateChange,
}: {
  voice: MobileVoiceController;
  disabled?: boolean;
  canAutoSend?: boolean;
  className?: string;
  onHoldStateChange?: (state: { active: boolean; zone: HoldVoiceGestureZone }) => void;
}) {
  const { tr } = useI18n();
  const pointerIdRef = useRef<number | null>(null);
  const startPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const holdTimerRef = useRef<number | null>(null);
  const isHoldModeRef = useRef(false);
  const zoneRef = useRef<HoldVoiceGestureZone>("transcribe");
  const [pressing, setPressing] = useState(false);

  const clearHoldTimer = useCallback(() => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  const resetPointer = useCallback(() => {
    clearHoldTimer();
    pointerIdRef.current = null;
    isHoldModeRef.current = false;
    zoneRef.current = "transcribe";
    setPressing(false);
    onHoldStateChange?.({ active: false, zone: "transcribe" });
  }, [clearHoldTimer, onHoldStateChange]);

  useEffect(() => () => {
    clearHoldTimer();
  }, [clearHoldTimer]);

  if (!voice.supported) return null;

  const isDisabled = disabled || voice.isRequestingMic || voice.isRecording || voice.isTranscribing;

  const handlePointerDown = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    if (isDisabled || ev.button > 0) return;
    ev.preventDefault();
    pointerIdRef.current = ev.pointerId;
    startPosRef.current = { x: ev.clientX, y: ev.clientY };
    isHoldModeRef.current = false;
    zoneRef.current = "transcribe";
    setPressing(true);
    try {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    } catch {
      // ignore if capture is unavailable
    }

    clearHoldTimer();
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null;
      if (pointerIdRef.current === null) return;
      isHoldModeRef.current = true;
      onHoldStateChange?.({ active: true, zone: "transcribe" });
      void voice.start();
    }, LONG_PRESS_MS);
  };

  const handlePointerMove = (ev: ReactPointerEvent<HTMLButtonElement>) => {
    if (pointerIdRef.current !== ev.pointerId || !isHoldModeRef.current) return;
    const dx = ev.clientX - startPosRef.current.x;
    const dy = ev.clientY - startPosRef.current.y;
    const nextZone = resolveHoldGestureZone(dx, dy, canAutoSend);
    if (nextZone !== zoneRef.current) {
      zoneRef.current = nextZone;
      onHoldStateChange?.({ active: true, zone: nextZone });
    }
  };

  const finishGesture = (ev: ReactPointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    if (pointerIdRef.current !== ev.pointerId) return;
    const wasHold = isHoldModeRef.current;
    const finalZone = zoneRef.current;
    try {
      if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
        ev.currentTarget.releasePointerCapture(ev.pointerId);
      }
    } catch {
      // ignore
    }
    resetPointer();

    if (cancelled) {
      if (wasHold) voice.cancel();
      return;
    }

    if (!wasHold) {
      // Tap -> locked free-hand recording mode
      void voice.start();
      return;
    }

    if (finalZone === "cancel") {
      voice.cancel();
    } else if (finalZone === "send" && canAutoSend) {
      voice.stop({ autoSend: true });
    } else {
      voice.stop({ autoSend: false });
    }
  };

  return (
    <button
      type="button"
      className={`${className}${pressing ? " is-pressing" : ""}`}
      aria-label={tr("语音输入：轻点锁定录音，长按快捷说话", "Voice input: tap to record, hold to speak")}
      title={tr("轻点锁定录音 · 长按快捷说话", "Tap to record · Hold to speak")}
      disabled={!pressing && isDisabled}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(ev) => finishGesture(ev, false)}
      onPointerCancel={(ev) => finishGesture(ev, true)}
      onLostPointerCapture={(ev) => {
        if (pointerIdRef.current === ev.pointerId) {
          finishGesture(ev, false);
        }
      }}
      onContextMenu={(ev) => ev.preventDefault()}
      onKeyDown={(ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          if (!isDisabled) void voice.start();
        }
      }}
    >
      {voice.isRequestingMic ? <span className="m-spinner is-sm" /> : <MicGlyph />}
    </button>
  );
}

export function MobileVoiceStatusBar({
  voice,
  canAutoSend = false,
  sendLabel,
}: {
  voice: MobileVoiceController;
  canAutoSend?: boolean;
  sendLabel?: string;
}) {
  const { tr } = useI18n();

  if (voice.isRecording) {
    return (
      <div className="m-composer-voice-bar is-locked" role="status" aria-live="polite">
        <button
          type="button"
          className="m-voice-cancel-btn"
          aria-label={tr("取消录音", "Cancel recording")}
          onClick={voice.cancel}
        >
          ×
        </button>

        <div className="m-voice-status">
          <MobileVoiceWave levels={voice.levels} tone={voice.isNearLimit ? "danger" : "accent"} />
          <span className={`m-voice-timer${voice.isNearLimit ? " is-warn" : ""}`}>
            {voice.isNearLimit
              ? tr("剩 {s}s", "{s}s left", { s: voice.remainingSec })
              : voice.formattedDuration}
          </span>
        </div>

        <div className="m-voice-actions">
          <button
            type="button"
            className="m-voice-secondary-btn"
            aria-label={tr("结束并转文字", "Stop and transcribe")}
            onClick={() => voice.stop({ autoSend: false })}
          >
            {tr("转文字", "To text")}
          </button>
          {canAutoSend && (
            <button
              type="button"
              className="m-voice-confirm-btn is-send"
              aria-label={tr("结束并直接发送", "Stop and send")}
              onClick={() => voice.stop({ autoSend: true })}
            >
              <SendUpGlyph />
              <span>{sendLabel ?? tr("发送", "Send")}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  if (voice.isTranscribing) {
    return (
      <div className="m-composer-voice-bar is-transcribing" role="status" aria-live="polite">
        <div className="m-voice-transcribe-info">
          <span className="m-spinner is-sm" />
          <span className="m-voice-label">
            {tr("正在转写 ({dur})…", "Transcribing ({dur})…", { dur: voice.formattedDuration })}
          </span>
        </div>
        <button
          type="button"
          className="m-voice-secondary-btn is-compact"
          onClick={voice.cancel}
        >
          {tr("取消", "Cancel")}
        </button>
      </div>
    );
  }

  if (voice.hasRetryableAudio) {
    return (
      <div className="m-composer-voice-bar is-failed" role="alert">
        <span className="m-voice-fail-copy">
          {tr("转写失败，音频已保留", "Transcription failed · audio saved")}
        </span>
        <div className="m-voice-actions">
          <button
            type="button"
            className="m-voice-discard-btn"
            onClick={voice.discardFailedAudio}
          >
            {tr("丢弃", "Discard")}
          </button>
          <button
            type="button"
            className="m-voice-confirm-btn"
            onClick={() => voice.retryTranscribe({ autoSend: false })}
          >
            {tr("重试转写", "Retry")}
          </button>
        </div>
      </div>
    );
  }

  return null;
}
