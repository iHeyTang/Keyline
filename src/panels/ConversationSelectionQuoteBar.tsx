import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  computeSelectionPopoverPosition,
  extractNormalizedSelectionText,
  isQuoteEligibleSelectionRange,
  matchSelectionQuoteShortcut,
  type SelectionPopoverPosition,
  type SelectionRectLike,
} from "../shared/conversation-selection-quote";
import { useI18n } from "../shared/i18n";
import { formatShortcutKey, isMacPlatform } from "../shared/platform-copy";
import "./conversation-selection-quote.css";

export interface ConversationSelectionQuoteAction {
  label: string;
  shortcutKey: string;
  title?: string;
  onSelect: (quotedText: string) => void;
}

export interface ConversationSelectionQuoteBarProps {
  container: HTMLElement | null;
  disabled?: boolean;
  primaryAction: ConversationSelectionQuoteAction;
  secondaryAction?: ConversationSelectionQuoteAction;
}

interface ActiveQuoteSelection {
  text: string;
  boundingRect: SelectionRectLike;
  lastLineRect: SelectionRectLike | null;
  position: SelectionPopoverPosition;
}

function toRectLike(rect: DOMRect): SelectionRectLike {
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  };
}

function pickLastVisibleClientRect(range: Range): SelectionRectLike | null {
  const rects = range.getClientRects();
  for (let i = rects.length - 1; i >= 0; i -= 1) {
    const rect = rects.item(i);
    if (rect && (rect.width > 0 || rect.height > 0)) {
      return toRectLike(rect);
    }
  }
  return null;
}

function hasOpenModalDialog(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector("dialog[open], [role='dialog'][aria-modal='true']"));
}

function isFocusedInsideEditable(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  if (!active || !(active instanceof HTMLElement)) return false;
  const tag = active.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA") return true;
  if (active.isContentEditable) return true;
  return false;
}

export function ConversationSelectionQuoteBar({
  container,
  disabled = false,
  primaryAction,
  secondaryAction,
}: ConversationSelectionQuoteBarProps) {
  const { tr } = useI18n();
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const pointerDownRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const [activeSelection, setActiveSelection] = useState<ActiveQuoteSelection | null>(null);

  const primaryActionRef = useRef(primaryAction);
  primaryActionRef.current = primaryAction;
  const secondaryActionRef = useRef(secondaryAction);
  secondaryActionRef.current = secondaryAction;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  const isMac = isMacPlatform();
  const hasSecondary = Boolean(secondaryAction);

  const estimatePopoverSize = useCallback(() => {
    const el = popoverRef.current;
    if (el && el.offsetWidth > 0 && el.offsetHeight > 0) {
      return { width: el.offsetWidth, height: el.offsetHeight };
    }
    return { width: hasSecondary ? 236 : 112, height: 34 };
  }, [hasSecondary]);

  const readLiveSelection = useCallback((): {
    text: string;
    boundingRect: SelectionRectLike;
    lastLineRect: SelectionRectLike | null;
    containerRect: SelectionRectLike;
  } | null => {
    if (!container || disabledRef.current || typeof window === "undefined") return null;
    if (hasOpenModalDialog()) return null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    if (!isQuoteEligibleSelectionRange(container, range)) return null;
    const text = extractNormalizedSelectionText(sel.toString());
    if (!text) return null;
    const bounding = toRectLike(range.getBoundingClientRect());
    if (bounding.width <= 0 && bounding.height <= 0) return null;
    const containerRect = toRectLike(container.getBoundingClientRect());
    if (containerRect.width <= 0 || containerRect.height <= 0) return null;
    return {
      text,
      boundingRect: bounding,
      lastLineRect: pickLastVisibleClientRect(range),
      containerRect,
    };
  }, [container]);

  const syncSelection = useCallback(() => {
    const live = readLiveSelection();
    if (!live) {
      setActiveSelection(null);
      return;
    }
    const size = estimatePopoverSize();
    const pos = computeSelectionPopoverPosition({
      boundingRect: live.boundingRect,
      lastLineRect: live.lastLineRect,
      containerRect: live.containerRect,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      popoverWidth: size.width,
      popoverHeight: size.height,
    });
    if (!pos) {
      setActiveSelection(null);
      return;
    }
    setActiveSelection((prev) => {
      if (
        prev
        && prev.text === live.text
        && prev.position.left === pos.left
        && prev.position.top === pos.top
        && prev.position.placement === pos.placement
      ) {
        return prev;
      }
      return {
        text: live.text,
        boundingRect: live.boundingRect,
        lastLineRect: live.lastLineRect,
        position: pos,
      };
    });
  }, [estimatePopoverSize, readLiveSelection]);

  const scheduleSync = useCallback(() => {
    if (typeof window === "undefined") return;
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
    }
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      syncSelection();
    });
  }, [syncSelection]);

  const triggerAction = useCallback((kind: "quote" | "secondary", explicitText?: string) => {
    const text = explicitText ?? readLiveSelection()?.text ?? activeSelection?.text;
    if (!text) return;
    const action = kind === "secondary" ? secondaryActionRef.current : primaryActionRef.current;
    if (!action) return;
    action.onSelect(text);
    try {
      window.getSelection()?.removeAllRanges();
    } catch { /* ignore */ }
    setActiveSelection(null);
  }, [activeSelection?.text, readLiveSelection]);

  useEffect(() => {
    if (disabled || !container) {
      setActiveSelection(null);
      return;
    }

    const onMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (popoverRef.current && target && popoverRef.current.contains(target)) {
        return;
      }
      pointerDownRef.current = true;
      setActiveSelection(null);
    };

    const onMouseUp = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (popoverRef.current && target && popoverRef.current.contains(target)) {
        return;
      }
      pointerDownRef.current = false;
      scheduleSync();
    };

    const onSelectionChange = () => {
      if (pointerDownRef.current) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setActiveSelection(null);
        return;
      }
      scheduleSync();
    };

    const onKeyUp = (ev: KeyboardEvent) => {
      if (ev.key === "Shift" || ev.key.startsWith("Arrow") || ev.key === "Home" || ev.key === "End") {
        scheduleSync();
      }
    };

    const onScrollOrResize = () => {
      scheduleSync();
    };

    const onKeyDownCapture = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setActiveSelection(null);
        return;
      }
      if (isFocusedInsideEditable()) return;
      const matched = matchSelectionQuoteShortcut(ev, isMac, Boolean(secondaryActionRef.current));
      if (!matched) return;
      const live = readLiveSelection();
      if (!live) return;
      ev.preventDefault();
      ev.stopPropagation();
      triggerAction(matched, live.text);
    };

    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("mouseup", onMouseUp, true);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("keyup", onKeyUp);
    container.addEventListener("scroll", onScrollOrResize, { passive: true, capture: true });
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    window.addEventListener("keydown", onKeyDownCapture, true);

    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("mouseup", onMouseUp, true);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("keyup", onKeyUp);
      container.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("keydown", onKeyDownCapture, true);
    };
  }, [container, disabled, isMac, readLiveSelection, scheduleSync, triggerAction]);

  // Refine exact pixel alignment once the pill mounts and its real width/height are measurable.
  useLayoutEffect(() => {
    if (!activeSelection || !container || !popoverRef.current || typeof window === "undefined") return;
    const width = popoverRef.current.offsetWidth;
    const height = popoverRef.current.offsetHeight;
    if (width <= 0 || height <= 0) return;
    const nextPos = computeSelectionPopoverPosition({
      boundingRect: activeSelection.boundingRect,
      lastLineRect: activeSelection.lastLineRect,
      containerRect: toRectLike(container.getBoundingClientRect()),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      popoverWidth: width,
      popoverHeight: height,
    });
    if (!nextPos) {
      setActiveSelection(null);
      return;
    }
    if (
      nextPos.left !== activeSelection.position.left
      || nextPos.top !== activeSelection.position.top
      || nextPos.placement !== activeSelection.position.placement
    ) {
      setActiveSelection((prev) => (prev ? { ...prev, position: nextPos } : null));
    }
  }, [activeSelection, container]);

  if (!activeSelection || disabled) return null;

  const primaryShortcut = formatShortcutKey(primaryAction.shortcutKey);
  const secondaryShortcut = secondaryAction ? formatShortcutKey(secondaryAction.shortcutKey) : null;

  const popover = (
    <div
      ref={popoverRef}
      className="kl-stream-quote-popover"
      data-placement={activeSelection.position.placement}
      style={{
        left: `${activeSelection.position.left}px`,
        top: `${activeSelection.position.top}px`,
      }}
      role="toolbar"
      aria-label={tr("引用所选对话内容", "Quote selected conversation text")}
      onMouseDown={(ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      }}
    >
      <button
        type="button"
        className="kl-stream-quote-btn"
        title={primaryAction.title ?? `${primaryAction.label} (${primaryShortcut})`}
        onClick={() => triggerAction("quote", activeSelection.text)}
      >
        <span className="kl-stream-quote-btn-label">{primaryAction.label}</span>
        <kbd className="kl-stream-quote-kbd">{primaryShortcut}</kbd>
      </button>
      {secondaryAction && secondaryShortcut && (
        <>
          <span className="kl-stream-quote-sep" aria-hidden="true" />
          <button
            type="button"
            className="kl-stream-quote-btn"
            title={secondaryAction.title ?? `${secondaryAction.label} (${secondaryShortcut})`}
            onClick={() => triggerAction("secondary", activeSelection.text)}
          >
            <span className="kl-stream-quote-btn-label">{secondaryAction.label}</span>
            <kbd className="kl-stream-quote-kbd">{secondaryShortcut}</kbd>
          </button>
        </>
      )}
    </div>
  );

  return typeof document !== "undefined" ? createPortal(popover, document.body) : popover;
}
