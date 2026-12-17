import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../shared/i18n";
import {
  describeTaskActionConfirm,
  type TaskConfirmActionKind,
} from "../shared/task-action-confirm";
import {
  computeContextMenuPosition,
  computeProjectPickerPopoverPosition,
  type FloatingMenuPosition,
  type PointLike,
} from "./task-project-move-model";

export interface TaskActionConfirmPopoverProps {
  open: boolean;
  kind: TaskConfirmActionKind;
  isActive?: boolean;
  taskTitle?: string;
  anchorEl?: HTMLElement | null;
  anchorPoint?: PointLike | null;
  align?: "start" | "end";
  busy?: boolean;
  onConfirm: () => Promise<void> | void;
  onSecondaryAction?: () => void;
  onClose: () => void;
}

export function TaskActionConfirmPopover({
  open,
  kind,
  isActive = false,
  taskTitle,
  anchorEl = null,
  anchorPoint = null,
  align = "end",
  busy = false,
  onConfirm,
  onSecondaryAction,
  onClose,
}: TaskActionConfirmPopoverProps) {
  const { tr } = useI18n();
  const popoverRef = useRef<HTMLDivElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [position, setPosition] = useState<FloatingMenuPosition>({
    left: 16,
    top: 64,
    maxHeight: 240,
    placement: "down",
  });

  const copy = describeTaskActionConfirm(kind, { isActive });
  const effectiveBusy = busy || submitting;

  const updatePosition = useCallback(() => {
    const viewport = {
      width: window.innerWidth,
      height: window.innerHeight,
    };
    const estimatedHeight = taskTitle ? 156 : 132;
    if (anchorPoint) {
      setPosition(
        computeContextMenuPosition(anchorPoint, viewport, {
          menuWidth: 272,
          estimatedHeight,
          maxMenuHeight: 260,
        }),
      );
      return;
    }
    if (anchorEl) {
      const rect = anchorEl.getBoundingClientRect();
      setPosition(
        computeProjectPickerPopoverPosition(rect, viewport, {
          popoverWidth: 272,
          estimatedHeight,
          maxPopoverHeight: 260,
          align,
        }),
      );
    }
  }, [align, anchorEl, anchorPoint, taskTitle]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) {
      setSubmitting(false);
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      cancelBtnRef.current?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, kind, anchorEl, anchorPoint]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (effectiveBusy) return;
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorEl && anchorEl.contains(target)) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !effectiveBusy) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        anchorEl?.focus({ preventScroll: true });
      }
    };
    const handleResize = () => updatePosition();
    const handleBlur = () => {
      if (!effectiveBusy) onClose();
    };
    const handleScroll = (event: Event) => {
      if (effectiveBusy) return;
      const target = event.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      onClose();
    };

    document.addEventListener("mousedown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleResize);
    window.addEventListener("blur", handleBlur);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [anchorEl, effectiveBusy, onClose, open, updatePosition]);

  if (!open || typeof document === "undefined") return null;

  const handleConfirmClick = async () => {
    if (effectiveBusy) return;
    setSubmitting(true);
    try {
      await onConfirm();
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      ref={popoverRef}
      className="pp-task-confirm-popover"
      role="dialog"
      aria-label={copy.title}
      data-tone={copy.tone}
      data-placement={position.placement}
      style={{
        left: position.left,
        ...(position.top !== undefined ? { top: position.top } : {}),
        ...(position.bottom !== undefined ? { bottom: position.bottom } : {}),
      }}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="pp-task-confirm-body">
        <div className="pp-task-confirm-head">
          <span className="pp-task-confirm-dot" data-tone={copy.tone} aria-hidden="true" />
          <strong className="pp-task-confirm-title">{copy.title}</strong>
        </div>
        {taskTitle?.trim() && (
          <div className="pp-task-confirm-target" title={taskTitle.trim()}>
            {taskTitle.trim()}
          </div>
        )}
        <p className="pp-task-confirm-desc">{copy.description}</p>
      </div>
      <div className="pp-task-confirm-foot">
        {copy.secondaryLabel && onSecondaryAction ? (
          <button
            type="button"
            className="pp-task-confirm-link"
            disabled={effectiveBusy}
            onClick={() => {
              onClose();
              onSecondaryAction();
            }}
          >
            {copy.secondaryLabel}
          </button>
        ) : (
          <span />
        )}
        <div className="pp-task-confirm-actions">
          <button
            ref={cancelBtnRef}
            type="button"
            className="pp-task-confirm-btn"
            disabled={effectiveBusy}
            onClick={onClose}
          >
            {tr("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="pp-task-confirm-btn pp-task-confirm-btn-primary"
            data-tone={copy.tone}
            disabled={effectiveBusy}
            onClick={() => { void handleConfirmClick(); }}
          >
            {effectiveBusy ? copy.busyLabel : copy.confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
