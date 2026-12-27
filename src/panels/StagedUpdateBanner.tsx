import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { UpdateStateSnapshot } from "../../packages/agent/protocol.ts";
import {
  computeStagedUpdatePopoverPosition,
  describeSidebarAppUpdate,
  describeStagedUpdateBanner,
  formatPlannedRestartResumeWhisper,
  type SidebarAppUpdateNotice,
  type StagedUpdateCardVisualState,
  type StagedUpdatePopoverPosition,
} from "./staged-update-presentation";
import { useI18n } from "../shared/i18n";
import "./staged-update-banner.css";

export {
  computeStagedUpdatePopoverPosition,
  describeStagedUpdateBanner,
  formatPlannedRestartResumeWhisper,
};

export interface StagedUpdateBannerProps {
  updateState: UpdateStateSnapshot | null;
  busyAction: "drain" | "apply" | "dismiss" | null;
  onToggleDrain: (enabled: boolean) => void;
  onApplyNow: () => void;
  onDismiss: () => void;
  appUpdate?: SidebarAppUpdateNotice | null;
  appUpdateBusy?: boolean;
  onApplyAppUpdate?: () => void;
  onDismissAppUpdate?: () => void;
}

function UpdateStateGlyph({
  visualState,
  draining,
  size = 13.5,
}: {
  visualState: StagedUpdateCardVisualState;
  draining: boolean;
  size?: number;
}) {
  if (draining) {
    return (
      <svg className="pp-update-spinner" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
        <circle className="pp-update-spinner-track" cx="8" cy="8" r="5.8" />
        <circle className="pp-update-spinner-arc" cx="8" cy="8" r="5.8" />
      </svg>
    );
  }
  if (visualState === "ui_only" || visualState === "broker_safe") {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8.8 1.8 3.6 8.8h4l-.8 5.4 5.6-7.2h-4l.4-5.2Z" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6" strokeWidth="1.35" />
      <path d="M8 10.6V5.4M5.7 7.6 8 5.3l2.3 2.3" />
    </svg>
  );
}

export function StagedUpdateBanner({
  updateState,
  busyAction,
  onToggleDrain,
  onApplyNow,
  onDismiss,
  appUpdate = null,
  appUpdateBusy = false,
  onApplyAppUpdate,
  onDismissAppUpdate,
}: StagedUpdateBannerProps) {
  const { tr } = useI18n();
  const hasStagedUpdate = Boolean(updateState?.stagedUpdate);
  const hasFallbackAppUpdate = !hasStagedUpdate && Boolean(appUpdate);
  const hasAnyUpdate = hasStagedUpdate || hasFallbackAppUpdate;
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<StagedUpdatePopoverPosition>({
    left: 16,
    bottom: 84,
    width: 292,
    maxHeight: 360,
    placement: "up",
  });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();
  const disabled = hasStagedUpdate ? busyAction !== null : appUpdateBusy;

  useEffect(() => {
    if (!hasAnyUpdate) {
      setOpen(false);
    }
  }, [hasAnyUpdate]);

  const updatePosition = useCallback(() => {
    const anchor = triggerRef.current;
    if (!anchor) return false;
    const rect = anchor.getBoundingClientRect();
    if (
      (rect.width === 0 && rect.height === 0)
      || rect.bottom < 0
      || rect.top > window.innerHeight
    ) {
      return false;
    }
    setPosition(
      computeStagedUpdatePopoverPosition(rect, {
        width: window.innerWidth,
        height: window.innerHeight,
      }),
    );
    return true;
  }, []);

  useLayoutEffect(() => {
    if (!open || !hasAnyUpdate) return;
    if (!updatePosition()) {
      setOpen(false);
    }
  }, [open, hasAnyUpdate, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (disabled) return;
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !disabled) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    const handleResize = () => {
      if (!updatePosition() && !disabled) {
        setOpen(false);
      }
    };
    const handleScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      if (!updatePosition() && !disabled) {
        setOpen(false);
      }
    };
    const handleBlur = () => {
      if (!disabled) setOpen(false);
    };

    document.addEventListener("mousedown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    window.addEventListener("blur", handleBlur);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("blur", handleBlur);
    };
  }, [disabled, open, updatePosition]);

  if (!hasAnyUpdate) return null;

  const info = hasStagedUpdate && updateState
    ? describeStagedUpdateBanner(updateState)
    : describeSidebarAppUpdate(appUpdate!);
  const hasTwoActions = info.showDrainButton || info.draining;
  const isApplying = hasStagedUpdate ? busyAction === "apply" : appUpdateBusy;
  const stripLabelText = isApplying
    ? (appUpdate?.kind === "native_download" && !hasStagedUpdate ? tr("正在打开…", "Opening…") : tr("正在切换…", "Switching…"))
    : info.stripLabel;
  const handleApply = () => {
    if (hasStagedUpdate) {
      onApplyNow();
    } else {
      onApplyAppUpdate?.();
    }
  };
  const handleDismiss = () => {
    setOpen(false);
    if (hasStagedUpdate) {
      onDismiss();
    } else {
      onDismissAppUpdate?.();
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="pp-update-strip"
        data-state={info.visualState}
        data-tone={info.tone}
        data-open={open ? "true" : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label={tr(
          "{title}，{detail}，点击查看更新详情与操作",
          "{title}, {detail}. Click to view update details and actions",
          { title: info.title, detail: info.detail },
        )}
        title={open ? undefined : info.tooltip}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="pp-update-strip-icon" data-state={info.visualState} aria-hidden="true">
          <UpdateStateGlyph visualState={info.visualState} draining={info.draining} size={13.5} />
        </span>
        <span className="pp-update-strip-label">{stripLabelText}</span>
        <span className="pp-update-strip-tag" data-tone={info.tone}>
          {info.tone === "busy" && <span className="pp-update-strip-tag-dot" aria-hidden="true" />}
          <span>{info.stripTag}</span>
        </span>
        <svg
          className="pp-update-strip-chevron"
          width="10"
          height="10"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 7.5 6 4.5 9 7.5" />
        </svg>
        {info.draining && (
          <span className="pp-update-strip-bar" aria-hidden="true">
            <span className="pp-update-strip-bar-fill" />
          </span>
        )}
      </button>

      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={popoverRef}
          id={popoverId}
          className="pp-update-popover"
          role="dialog"
          aria-label={info.title}
          data-state={info.visualState}
          data-tone={info.tone}
          data-placement={position.placement}
          style={{
            left: position.left,
            width: position.width,
            maxHeight: position.maxHeight,
            ...(position.top !== undefined ? { top: position.top } : {}),
            ...(position.bottom !== undefined ? { bottom: position.bottom } : {}),
          }}
          onClick={(event) => event.stopPropagation()}
        >
          <div className="pp-update-popover-head">
            <span className="pp-update-popover-icon" data-state={info.visualState} aria-hidden="true">
              <UpdateStateGlyph visualState={info.visualState} draining={info.draining} size={14} />
            </span>
            <div className="pp-update-popover-heading">
              <div className="pp-update-popover-title">{info.title}</div>
              <div className="pp-update-popover-version">{info.versionMeta}</div>
            </div>
            <span className="pp-update-popover-status" data-tone={info.tone}>
              <span className="pp-update-popover-status-dot" aria-hidden="true" />
              <span>{info.statusBadge}</span>
            </span>
          </div>

          {info.draining && (
            <div className="pp-update-popover-progress" aria-hidden="true">
              <span className="pp-update-popover-progress-fill" />
            </div>
          )}

          <p className="pp-update-popover-desc">{info.explanation}</p>

          {info.activeItems.length > 0 && (
            <div className="pp-update-popover-work">
              <div className="pp-update-popover-work-head">
                <span>
                  {info.visualState === "ui_only"
                    ? tr("后台运行中（热切不受影响）", "Running in background (unaffected by hot reload)")
                    : info.visualState === "broker_safe"
                      ? tr("运行中（托管保活，更新不中断）", "Running (broker-protected across update)")
                      : tr("当前进行中", "Currently in progress")}
                </span>
                <span className="pp-update-popover-work-count">
                  {tr("{count} 项", info.activeItems.length === 1 ? "{count} item" : "{count} items", { count: info.activeItems.length })}
                </span>
              </div>
              <ul className="pp-update-popover-work-list">
                {info.activeItems.map((item) => (
                  <li key={`${item.kind}-${item.id}`} className="pp-update-popover-work-item">
                    <span className="pp-update-popover-work-kind" data-kind={item.kind}>
                      {item.kindLabel}
                    </span>
                    <span className="pp-update-popover-work-title" title={item.title}>
                      {item.title}
                    </span>
                    {item.metaLabel && (
                      <span
                        className="pp-update-popover-work-meta"
                        data-approval={item.waitingApproval ? "true" : undefined}
                        data-protected={item.brokerProtected ? "true" : undefined}
                      >
                        {item.metaLabel}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className={`pp-update-popover-actions${hasTwoActions ? " is-split" : ""}`}>
            {info.showDrainButton && (
              <button
                type="button"
                className={`pp-update-btn ${info.visualState === "broker_safe" ? "pp-update-btn-secondary" : "pp-update-btn-primary"}`}
                disabled={disabled}
                onClick={() => onToggleDrain(true)}
              >
                {busyAction === "drain" ? tr("设置中…", "Setting…") : info.drainLabel}
              </button>
            )}
            {info.draining && (
              <button
                type="button"
                className="pp-update-btn pp-update-btn-secondary"
                disabled={disabled}
                onClick={() => onToggleDrain(false)}
              >
                {busyAction === "drain" ? tr("取消中…", "Canceling…") : info.drainLabel}
              </button>
            )}
            <button
              type="button"
              className={`pp-update-btn ${hasTwoActions && info.visualState !== "broker_safe" ? "pp-update-btn-secondary" : "pp-update-btn-primary"}`}
              disabled={disabled}
              title={info.applyTooltip}
              onClick={handleApply}
            >
              {isApplying
                ? (appUpdate?.kind === "native_download" && !hasStagedUpdate ? tr("正在打开…", "Opening…") : tr("切换中…", "Switching…"))
                : info.applyLabel}
            </button>
          </div>

          <div className="pp-update-popover-foot">
            <span className="pp-update-popover-hint">{info.footerHint}</span>
            <button
              type="button"
              className="pp-update-popover-dismiss"
              disabled={disabled}
              title={hasStagedUpdate
                ? tr("暂时收起更新横条（已暂存的新包仍保留）", "Temporarily hide the update banner (the staged update remains ready)")
                : tr("暂时收起更新提示", "Temporarily hide the update notice")}
              onClick={handleDismiss}
            >
              {busyAction === "dismiss" ? tr("收起中…", "Dismissing…") : tr("稍后提醒", "Remind Later")}
            </button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
