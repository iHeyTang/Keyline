import type { UpdateStateSnapshot } from "../../packages/agent/protocol.ts";
import {
  describeStagedUpdateBanner,
  formatPlannedRestartResumeWhisper,
} from "./staged-update-presentation";
import "./staged-update-banner.css";

export { describeStagedUpdateBanner, formatPlannedRestartResumeWhisper };

export interface StagedUpdateBannerProps {
  updateState: UpdateStateSnapshot | null;
  busyAction: "drain" | "apply" | "dismiss" | null;
  onToggleDrain: (enabled: boolean) => void;
  onApplyNow: () => void;
  onDismiss: () => void;
}

export function StagedUpdateBanner({
  updateState,
  busyAction,
  onToggleDrain,
  onApplyNow,
  onDismiss,
}: StagedUpdateBannerProps) {
  if (!updateState?.stagedUpdate) return null;
  const info = describeStagedUpdateBanner(updateState);
  const disabled = busyAction !== null;

  return (
    <div
      className="pp-update-card"
      data-state={info.visualState}
      role="status"
      aria-live="polite"
      title={info.tooltip}
    >
      <div className="pp-update-card-head">
        <span className="pp-update-card-icon" data-state={info.visualState} aria-hidden="true">
          {info.draining ? (
            <svg className="pp-update-spinner" width="14" height="14" viewBox="0 0 16 16">
              <circle className="pp-update-spinner-track" cx="8" cy="8" r="5.8" />
              <circle className="pp-update-spinner-arc" cx="8" cy="8" r="5.8" />
            </svg>
          ) : info.visualState === "ui_only" ? (
            <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
              <path d="M8.8 1.8 3.6 8.8h4l-.8 5.4 5.6-7.2h-4l.4-5.2Z" />
            </svg>
          ) : (
            <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="8" cy="8" r="6" strokeWidth="1.35" />
              <path d="M8 10.6V5.4M5.7 7.6 8 5.3l2.3 2.3" />
            </svg>
          )}
        </span>
        <span className="pp-update-card-copy">
          <span className="pp-update-card-title">{info.title}</span>
          <span className="pp-update-card-sub">{info.detail}</span>
        </span>
        <button
          type="button"
          className="pp-update-card-dismiss"
          disabled={disabled}
          aria-label="稍后提醒更新"
          title="暂时收起（已暂存的新包仍保留）"
          onClick={onDismiss}
        >
          <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
            <path d="m3 3 6 6M9 3 3 9" />
          </svg>
        </button>
      </div>

      <div className={`pp-update-card-actions${info.draining ? " is-split" : ""}`}>
        {info.showDrainButton && (
          <button
            type="button"
            className="pp-update-btn pp-update-btn-primary"
            disabled={disabled}
            onClick={() => onToggleDrain(true)}
          >
            {busyAction === "drain" ? "设置中…" : info.drainLabel}
          </button>
        )}
        {info.draining && (
          <button
            type="button"
            className="pp-update-btn pp-update-btn-secondary"
            disabled={disabled}
            onClick={() => onToggleDrain(false)}
          >
            {busyAction === "drain" ? "取消中…" : "取消"}
          </button>
        )}
        <button
          type="button"
          className={`pp-update-btn ${info.showDrainButton || info.draining ? "pp-update-btn-secondary" : "pp-update-btn-primary"}`}
          disabled={disabled}
          title="保存当前任务进度、保留后台运行中的长命令，并在重启后自动续跑"
          onClick={onApplyNow}
        >
          {busyAction === "apply" ? "切换中…" : info.applyLabel}
        </button>
      </div>

      {info.draining && (
        <span className="pp-update-card-bar" aria-hidden="true">
          <span className="pp-update-card-bar-fill" />
        </span>
      )}
    </div>
  );
}
