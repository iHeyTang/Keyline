import type { ActiveSpacePeerCall } from "../../packages/agent/protocol.ts";
import { useI18n } from "../shared/i18n";

export interface SpacePeerActiveBannerProps {
  calls: readonly ActiveSpacePeerCall[];
  busy?: boolean;
  onEmergencyStop: (spaceKey?: string) => void;
}

export function SpacePeerActiveBanner({
  calls,
  busy = false,
  onEmergencyStop,
}: SpacePeerActiveBannerProps) {
  const { tr } = useI18n();
  if (!calls || calls.length === 0) return null;

  const primary = calls[0]!;
  const extraCount = calls.length - 1;
  const headline = extraCount > 0
    ? tr(
        "正在被「{device}」等 {count} 个任务协同调用（空间：{space}）",
        "Remote peer \"{device}\" (+{extra} more) executing in Space \"{space}\"",
        { device: primary.callerDeviceName, count: calls.length, extra: extraCount, space: primary.spaceName },
      )
    : tr(
        "正在被「{device}」协同调用（空间：{space}）",
        "Being collaborated on by \"{device}\" (Space: {space})",
        { device: primary.callerDeviceName, space: primary.spaceName },
      );

  return (
    <div className="pp-space-peer-active-banner" role="status" aria-live="polite">
      <div className="pp-space-peer-active-copy">
        <span className="pp-space-peer-active-pulse" aria-hidden="true" />
        <div className="pp-space-peer-active-text">
          <span className="pp-space-peer-active-title">{headline}</span>
          {primary.summary && (
            <code className="pp-space-peer-active-cmd" title={primary.summary}>
              {primary.summary}
            </code>
          )}
        </div>
      </div>
      <button
        type="button"
        className="pp-space-peer-kill-btn"
        disabled={busy}
        onClick={() => onEmergencyStop(extraCount === 0 ? primary.spaceKey : undefined)}
      >
        {busy
          ? tr("正在中止…", "Stopping…")
          : tr("中止并关闭远程执行", "Abort & Disable Remote Exec")}
      </button>
    </div>
  );
}
