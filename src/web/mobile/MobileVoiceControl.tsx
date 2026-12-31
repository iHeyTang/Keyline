import { useI18n } from "../../shared/i18n.ts";
import { useNotice } from "../../shared/FloatingNotice.tsx";
import type { useMobileCloudVoice } from "./useMobileCloudVoice.ts";

type MobileVoiceController = ReturnType<typeof useMobileCloudVoice>;

function MicGlyph() {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="7" y="2.4" width="6" height="9.6" rx="3" />
      <path d="M4.3 9.8a5.7 5.7 0 0 0 11.4 0M10 15.5v2.3M7.2 17.8h5.6" />
    </svg>
  );
}

function MobileVoiceWave({
  levels,
  tone = "accent",
}: {
  levels: readonly number[];
  tone?: "accent" | "danger";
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

export function MobileVoiceTriggerButton({
  voice,
  disabled,
}: {
  voice: MobileVoiceController;
  disabled?: boolean;
}) {
  const { tr } = useI18n();
  const showNotice = useNotice();
  return (
    <button
      type="button"
      className="m-composer-control m-voice-trigger"
      aria-label={tr("开始语音输入", "Start voice dictation")}
      disabled={disabled}
      onClick={() => {
        if (voice.supported) void voice.start();
        else showNotice(tr("当前无法使用麦克风。请检查浏览器权限，或用键盘输入。", "Microphone unavailable. Check browser permissions, or type your message."), { tone: "info" });
      }}
    >
      <MicGlyph />
    </button>
  );
}

export function MobileVoiceStatusBar({ voice }: { voice: MobileVoiceController }) {
  const { tr } = useI18n();

  if (voice.isRequestingMic) {
    return (
      <div className="m-composer-voice-bar is-transcribing">
        <span className="m-voice-transcribe-info" role="status">
          <span className="m-spinner is-sm" aria-hidden="true" />
          <span className="m-voice-label">{tr("正在打开麦克风…", "Opening microphone…")}</span>
        </span>
        <button type="button" className="m-voice-secondary-btn" onClick={voice.cancel}>
          {tr("取消", "Cancel")}
        </button>
      </div>
    );
  }

  if (voice.isRecording) {
    return (
      <div className="m-composer-voice-bar is-recording">
        <button
          type="button"
          className="m-voice-cancel-btn"
          aria-label={tr("取消录音", "Cancel recording")}
          onClick={voice.cancel}
        >
          {tr("取消", "Cancel")}
        </button>

        <div className="m-voice-status">
          <span className="m-voice-recording-label" role="status">{tr("录音中", "Recording")}</span>
          <MobileVoiceWave levels={voice.levels} tone={voice.isNearLimit ? "danger" : "accent"} />
          <span className={`m-voice-timer${voice.isNearLimit ? " is-warn" : ""}`}>
            {voice.isNearLimit
              ? tr("剩 {s}s", "{s}s left", { s: voice.remainingSec })
              : voice.formattedDuration}
          </span>
        </div>

        <button
          type="button"
          className="m-voice-confirm-btn"
          onClick={() => voice.stop()}
        >
          <span className="m-voice-stop-glyph" aria-hidden="true" />
          {tr("完成", "Done")}
        </button>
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
            onClick={() => voice.retryTranscribe()}
          >
            {tr("重试转写", "Retry")}
          </button>
        </div>
      </div>
    );
  }

  return null;
}
