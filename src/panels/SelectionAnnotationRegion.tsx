import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import { reviewQueueStore, type ReviewAnnotationLocator } from "../shared/review-queue";
import "./review-queue.css";

interface ActiveSelection {
  text: string;
  x: number;
  y: number;
}

export function SelectionAnnotationRegion({
  className,
  buildLocator,
  children,
}: {
  className?: string;
  buildLocator: (selectedText: string) => ReviewAnnotationLocator;
  children: ReactNode;
}) {
  const { tr } = useI18n();
  const containerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [selection, setSelection] = useState<ActiveSelection | null>(null);
  const [composing, setComposing] = useState(false);
  const [comment, setComment] = useState("");

  const clearPopover = useCallback(() => {
    setSelection(null);
    setComposing(false);
    setComment("");
  }, []);

  const captureSelection = useCallback(() => {
    const container = containerRef.current;
    if (!container || typeof window === "undefined") return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      if (!composing) setSelection(null);
      return;
    }
    const text = sel.toString().replace(/\s+/g, " ").trim();
    if (text.length < 2) {
      if (!composing) setSelection(null);
      return;
    }
    const range = sel.getRangeAt(0);
    const anchorInside = container.contains(range.commonAncestorContainer);
    if (!anchorInside) {
      if (!composing) setSelection(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    const clampedX = Math.max(120, Math.min(window.innerWidth - 120, rect.left + rect.width / 2));
    const clampedY = Math.max(52, rect.top);
    setSelection({
      text: text.slice(0, 600),
      x: clampedX,
      y: clampedY,
    });
  }, [composing]);

  useEffect(() => {
    const onMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (popoverRef.current && target && popoverRef.current.contains(target)) {
        return;
      }
      if (composing) {
        clearPopover();
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && (selection || composing)) {
        ev.preventDefault();
        clearPopover();
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [selection, composing, clearPopover]);

  useEffect(() => {
    if (composing) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [composing]);

  const handleSubmit = () => {
    if (!selection || !comment.trim()) return;
    reviewQueueStore.add({
      locator: buildLocator(selection.text),
      comment: comment.trim(),
    });
    window.getSelection()?.removeAllRanges();
    clearPopover();
  };

  const popover = selection ? (
    <div
      ref={popoverRef}
      className="kl-sel-popover"
      style={{ left: `${selection.x}px`, top: `${selection.y}px` }}
      role="dialog"
      aria-label={tr("添加划词批注", "Add selection annotation")}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {!composing ? (
        <button
          type="button"
          className="kl-sel-popover-trigger"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setComposing(true)}
        >
          {tr("+ 批注修订", "+ Annotate")}
        </button>
      ) : (
        <>
          <div className="kl-sel-popover-quote">“{selection.text}”</div>
          <div className="kl-sel-popover-row">
            <input
              ref={inputRef}
              type="text"
              className="kl-review-inline-input"
              placeholder={tr("说明这段怎么改…", "Describe what to change…")}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  handleSubmit();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  clearPopover();
                }
              }}
            />
            <Button variant="filled" size="small" disabled={!comment.trim()} onClick={handleSubmit}>
              {tr("加入", "Add")}
            </Button>
          </div>
        </>
      )}
    </div>
  ) : null;

  return (
    <div
      ref={containerRef}
      className={className ? `kl-sel-annot-wrap ${className}` : "kl-sel-annot-wrap"}
      onMouseUp={() => {
        requestAnimationFrame(captureSelection);
      }}
      onKeyUp={() => {
        requestAnimationFrame(captureSelection);
      }}
    >
      {children}
      {popover && (typeof document !== "undefined" ? createPortal(popover, document.body) : popover)}
    </div>
  );
}
