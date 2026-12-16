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
      className={`pp-update-banner${info.draining ? " is-draining" : ""}${updateState.stagedUpdate.uiOnly && !updateState.workStatus.uiCoupledBusy ? " is-ui-only" : ""}`}
      role="status"
      aria-live="polite"
      title={info.tooltip}
    >
      <div className="pp-update-banner-left">
        <span className="pp-update-banner-dot" aria-hidden="true" />
        <span className="pp-update-banner-title">{info.title}</span>
        <span className="pp-update-banner-detail">{info.detail}</span>
      </div>
      <div className="pp-update-banner-actions">
        {info.showDrainButton && (
          <button
            type="button"
            className="pp-update-btn pp-update-btn-primary"
            disabled={disabled}
            onClick={() => onToggleDrain(true)}
          >
            {busyAction === "drain" ? "设置中…" : "空闲时自动更新"}
          </button>
        )}
        {info.draining && (
          <button
            type="button"
            className="pp-update-btn pp-update-btn-ghost"
            disabled={disabled}
            onClick={() => onToggleDrain(false)}
          >
            {busyAction === "drain" ? "取消中…" : "取消等待"}
          </button>
        )}
        <button
          type="button"
          className={`pp-update-btn ${info.showDrainButton || info.draining ? "pp-update-btn-secondary" : "pp-update-btn-primary"}`}
          disabled={disabled}
          title="保存当前任务进度、保留后台运行中的长命令，并在重启后自动续跑"
          onClick={onApplyNow}
        >
          {busyAction === "apply" ? "正在切换…" : info.applyLabel}
        </button>
        <button
          type="button"
          className="pp-update-btn-dismiss"
          disabled={disabled}
          aria-label="稍后提醒"
          title="暂时收起（已暂存的新包仍保留）"
          onClick={onDismiss}
        >
          ×
        </button>
      </div>
    </div>
  );
}
