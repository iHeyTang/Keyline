import { useCallback, useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useI18n } from "./i18n.ts";
import type { DesktopVoiceEngineMode, DesktopVoicePhase, LastVoiceInsertSnapshot } from "./useVoiceDictation.ts";
import "./desktop-voice-bar.css";

export interface DesktopVoiceController {
  supported: boolean;
  mode: DesktopVoiceEngineMode;
  phase: DesktopVoicePhase;
  listening: boolean;
  isTranscribing: boolean;
  isRequestingMic: boolean;
  hasRetryableAudio: boolean;
  elapsedSec: number;
  remainingSec: number;
  isNearLimit: boolean;
  formattedDuration: string;
  levels: readonly number[];
  lastInserted: LastVoiceInsertSnapshot | null;
  start: () => Promise<void>;
  stop: () => void;
  cancel: () => void;
  toggle: () => void;
  retryTranscribe: () => void;
  discardFailedAudio: () => void;
  undoLastInsert: () => void;
  clearLastInserted: () => void;
}

const DESKTOP_HOLD_MS = 240;

/**
 * Unified desktop mic button gesture handler:
 * - Quick click (<240ms): toggles locked dictation mode.
 * - Press & hold (>=240ms): records while held and stops on release.
 */
export function useDesktopMicButtonProps(
  voice: Pick<DesktopVoiceController, "listening" | "isTranscribing" | "isRequestingMic" | "start" | "stop" | "toggle">,
  disabled = false,
) {
  const timerRef = useRef<number | null>(null);
  const holdStartedRef = useRef(false);
  const activePointerRef = useRef<number | null>(null);

  const windowCleanupRef = useRef<(() => void) | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const clearWindowHoldListeners = useCallback(() => {
    if (windowCleanupRef.current) {
      windowCleanupRef.current();
      windowCleanupRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    clearTimer();
    clearWindowHoldListeners();
  }, [clearTimer, clearWindowHoldListeners]);

  const onPointerDown = useCallback((ev: ReactPointerEvent<HTMLElement>) => {
    if (disabled || ev.button !== 0 || voice.isTranscribing || voice.isRequestingMic) return;
    ev.preventDefault();
    if (voice.listening) {
      // Clicking while already recording stops cleanly on click/up.
      activePointerRef.current = ev.pointerId;
      holdStartedRef.current = false;
      return;
    }
    const pointerId = ev.pointerId;
    activePointerRef.current = pointerId;
    holdStartedRef.current = false;
    try {
      ev.currentTarget.setPointerCapture(pointerId);
    } catch {
      // ignore
    }
    clearTimer();
    clearWindowHoldListeners();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (activePointerRef.current !== pointerId) return;
      holdStartedRef.current = true;
      // Listen on window so hold-to-speak still stops cleanly if the trigger button
      // unmounts when the composer footer swaps into the voice bar.
      const onWinRelease = (winEv: PointerEvent) => {
        if (winEv.pointerId !== pointerId) return;
        clearWindowHoldListeners();
        if (activePointerRef.current !== pointerId) return;
        activePointerRef.current = null;
        holdStartedRef.current = false;
        voice.stop();
      };
      window.addEventListener("pointerup", onWinRelease, true);
      window.addEventListener("pointercancel", onWinRelease, true);
      windowCleanupRef.current = () => {
        window.removeEventListener("pointerup", onWinRelease, true);
        window.removeEventListener("pointercancel", onWinRelease, true);
      };
      void voice.start();
    }, DESKTOP_HOLD_MS);
  }, [clearTimer, clearWindowHoldListeners, disabled, voice]);

  const finishPointer = useCallback((ev: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    if (activePointerRef.current !== ev.pointerId) return;
    const wasHold = holdStartedRef.current;
    clearTimer();
    clearWindowHoldListeners();
    activePointerRef.current = null;
    holdStartedRef.current = false;
    try {
      if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
        ev.currentTarget.releasePointerCapture(ev.pointerId);
      }
    } catch {
      // ignore
    }
    if (cancelled) {
      if (wasHold) voice.stop();
      return;
    }
    if (wasHold) {
      voice.stop();
    } else {
      voice.toggle();
    }
  }, [clearTimer, clearWindowHoldListeners, voice]);

  return {
    onPointerDown,
    onPointerUp: (ev: ReactPointerEvent<HTMLElement>) => finishPointer(ev, false),
    onPointerCancel: (ev: ReactPointerEvent<HTMLElement>) => finishPointer(ev, true),
    onKeyDown: (ev: ReactKeyboardEvent<HTMLElement>) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        if (!disabled && !voice.isTranscribing && !voice.isRequestingMic) {
          voice.toggle();
        }
      }
    },
  };
}

export function DesktopVoiceBar({
  voice,
  compact = false,
  variant = "strip",
}: {
  voice: DesktopVoiceController;
  compact?: boolean;
  variant?: "strip" | "footer";
}) {
  const { tr } = useI18n();

  const { listening, isTranscribing, cancel } = voice;
  const variantClass = `${compact ? " is-compact" : ""}${variant === "footer" ? " is-footer" : ""}`;

  useEffect(() => {
    if (!listening && !isTranscribing) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        cancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [listening, isTranscribing, cancel]);

  if (voice.listening) {
    return (
      <div className={`kl-voice-strip is-recording${variantClass}`} role="status" aria-live="polite">
        <div className="kl-voice-strip-left">
          <span className="kl-voice-live-dot" aria-hidden="true" />
          <span className={`kl-voice-wave${voice.isNearLimit ? " is-warn" : ""}`} aria-hidden="true">
            {voice.levels.map((lv, idx) => (
              <i key={idx} style={{ height: `${Math.round(Math.max(0.2, Math.min(1, lv)) * 14)}px` }} />
            ))}
          </span>
          <span className={`kl-voice-timer${voice.isNearLimit ? " is-warn" : ""}`}>
            {voice.isNearLimit
              ? tr("剩 {s}s", "{s}s left", { s: voice.remainingSec })
              : voice.formattedDuration}
          </span>
        </div>
        <div className="kl-voice-strip-actions">
          <button
            type="button"
            className="kl-voice-btn is-ghost"
            onClick={voice.cancel}
          >
            <span>{tr("取消", "Cancel")}</span>
            <span className="kl-voice-key-hint" aria-hidden="true">Esc</span>
          </button>
          <button
            type="button"
            className="kl-voice-btn is-primary"
            onClick={voice.stop}
          >
            <span>{tr("完成", "Done")}</span>
          </button>
        </div>
      </div>
    );
  }

  if (voice.isTranscribing) {
    return (
      <div className={`kl-voice-strip is-transcribing${variantClass}`} role="status" aria-live="polite">
        <div className="kl-voice-strip-left">
          <span className="kl-voice-spinner" aria-hidden="true" />
          <span className="kl-voice-label">
            {tr("正在转写 {dur}…", "Transcribing {dur}…", { dur: voice.formattedDuration })}
          </span>
        </div>
        <div className="kl-voice-strip-actions">
          <button
            type="button"
            className="kl-voice-btn is-ghost"
            onClick={voice.cancel}
          >
            <span>{tr("取消", "Cancel")}</span>
            <span className="kl-voice-key-hint" aria-hidden="true">Esc</span>
          </button>
        </div>
      </div>
    );
  }

  if (voice.hasRetryableAudio) {
    return (
      <div className={`kl-voice-strip is-failed${variantClass}`} role="alert">
        <div className="kl-voice-strip-left">
          <span className="kl-voice-fail-label">
            {tr("转写失败，音频已保留", "Transcription failed · audio saved")}
          </span>
        </div>
        <div className="kl-voice-strip-actions">
          <button
            type="button"
            className="kl-voice-btn is-ghost"
            onClick={voice.discardFailedAudio}
          >
            {tr("丢弃", "Discard")}
          </button>
          <button
            type="button"
            className="kl-voice-btn is-primary"
            onClick={voice.retryTranscribe}
          >
            {tr("重试", "Retry")}
          </button>
        </div>
      </div>
    );
  }

  if (variant === "footer") {
    return null;
  }

  if (voice.lastInserted) {
    return (
      <div className={`kl-voice-strip is-undo${variantClass}`} role="status">
        <div className="kl-voice-strip-left">
          <span className="kl-voice-undo-label">
            {tr("已插入语音（{n} 字）", "Inserted voice ({n} chars)", { n: voice.lastInserted.charCount })}
          </span>
        </div>
        <div className="kl-voice-strip-actions">
          <button
            type="button"
            className="kl-voice-btn is-ghost is-undo-btn"
            onClick={voice.undoLastInsert}
          >
            {tr("↩ 撤回", "↩ Undo")}
          </button>
          <button
            type="button"
            className="kl-voice-dismiss"
            aria-label={tr("关闭提示", "Dismiss")}
            onClick={voice.clearLastInserted}
          >
            ×
          </button>
        </div>
      </div>
    );
  }

  return null;
}
