import {
  memo, useCallback, useEffect, useMemo, useRef, useState,
  type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode,
} from "react";
import { Tooltip } from "../../packages/ui/index.js";

const DEFAULT_WIDTH_STORAGE_KEY = "keyline.paperclip.listRailWidth";
const WIDTH_SYNC_EVENT = "keyline:list-rail-width";
const DEFAULT_RAIL_WIDTH = 256;
const MIN_RAIL_WIDTH = 200;
const MAX_RAIL_WIDTH = 420;

function clampRailWidth(width: number, minWidth: number, maxWidth: number): number {
  return Math.round(Math.max(minWidth, Math.min(maxWidth, width)));
}

export interface DeskListSidebarState {
  open: boolean;
  setOpen: (next: boolean) => void;
  toggle: () => void;
  width: number;
  setWidth: (next: number) => void;
  resetWidth: () => void;
  resizing: boolean;
  setResizing: (next: boolean) => void;
  minWidth: number;
  maxWidth: number;
  defaultWidth: number;
}

export function useDeskListSidebar({
  openStorageKey,
  widthStorageKey = DEFAULT_WIDTH_STORAGE_KEY,
  defaultOpen = true,
  defaultWidth = DEFAULT_RAIL_WIDTH,
  minWidth = MIN_RAIL_WIDTH,
  maxWidth = MAX_RAIL_WIDTH,
}: {
  openStorageKey: string;
  widthStorageKey?: string;
  defaultOpen?: boolean;
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
}): DeskListSidebarState {
  const [open, setOpenState] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(openStorageKey);
      if (saved === "0") return false;
      if (saved === "1") return true;
    } catch { /* ignore */ }
    return defaultOpen;
  });

  const [width, setWidthState] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(widthStorageKey));
      if (Number.isFinite(saved) && saved >= minWidth && saved <= maxWidth) {
        return Math.round(saved);
      }
    } catch { /* ignore */ }
    return defaultWidth;
  });

  const [resizing, setResizing] = useState(false);

  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    try { localStorage.setItem(openStorageKey, next ? "1" : "0"); } catch { /* ignore */ }
  }, [openStorageKey]);

  const toggle = useCallback(() => {
    setOpenState((prev) => {
      const next = !prev;
      try { localStorage.setItem(openStorageKey, next ? "1" : "0"); } catch { /* ignore */ }
      return next;
    });
  }, [openStorageKey]);

  const setWidth = useCallback((next: number) => {
    const clamped = clampRailWidth(next, minWidth, maxWidth);
    setWidthState(clamped);
    try { localStorage.setItem(widthStorageKey, String(clamped)); } catch { /* ignore */ }
    window.dispatchEvent(new CustomEvent(WIDTH_SYNC_EVENT, { detail: { key: widthStorageKey, width: clamped } }));
  }, [minWidth, maxWidth, widthStorageKey]);

  const resetWidth = useCallback(() => {
    setWidth(defaultWidth);
  }, [defaultWidth, setWidth]);

  useEffect(() => {
    const onSync = (event: Event) => {
      const detail = (event as CustomEvent<{ key?: string; width?: number }>).detail;
      if (!detail || detail.key !== widthStorageKey || typeof detail.width !== "number") return;
      setWidthState((curr) => (curr === detail.width ? curr : detail.width!));
    };
    window.addEventListener(WIDTH_SYNC_EVENT, onSync);
    return () => window.removeEventListener(WIDTH_SYNC_EVENT, onSync);
  }, [widthStorageKey]);

  return useMemo(() => ({
    open,
    setOpen,
    toggle,
    width,
    setWidth,
    resetWidth,
    resizing,
    setResizing,
    minWidth,
    maxWidth,
    defaultWidth,
  }), [
    open,
    setOpen,
    toggle,
    width,
    setWidth,
    resetWidth,
    resizing,
    minWidth,
    maxWidth,
    defaultWidth,
  ]);
}

export function DeskListSidebarToggle({
  open,
  onToggle,
  label = "列表",
}: {
  open: boolean;
  onToggle: () => void;
  label?: string;
}) {
  const tip = open ? `收起${label}` : `展开${label}`;
  return (
    <Tooltip
      content={tip}
      placement="down"
      renderAnchor={(props) => (
        <button
          {...props}
          type="button"
          className="pp-topbar-icon-btn"
          data-active={open || undefined}
          aria-pressed={open}
          aria-label={tip}
          onClick={onToggle}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            {open && (
              <path
                d="M2.9 4.95c0-1.1.5-1.55 1.55-1.55h1.3v9.2h-1.3c-1.05 0-1.55-.45-1.55-1.55v-6.1Z"
                fill="currentColor"
                fillOpacity="0.16"
                stroke="none"
              />
            )}
            <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2.2" />
            <path d="M5.75 2.75v10.5" />
          </svg>
        </button>
      )}
    />
  );
}

export const DeskListSidebar = memo(function DeskListSidebar({
  open,
  width,
  minWidth = MIN_RAIL_WIDTH,
  maxWidth = MAX_RAIL_WIDTH,
  resizing,
  onResizeWidth,
  onResetWidth,
  onResizingChange,
  ariaLabel,
  className,
  bodyLayout = "scroll",
  header,
  footer,
  children,
}: {
  open: boolean;
  width: number;
  minWidth?: number;
  maxWidth?: number;
  resizing: boolean;
  onResizeWidth: (width: number) => void;
  onResetWidth: () => void;
  onResizingChange: (resizing: boolean) => void;
  ariaLabel: string;
  className?: string;
  bodyLayout?: "scroll" | "split";
  header?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const drawerRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLElement>(null);
  const dragRef = useRef<{
    startX: number;
    startWidth: number;
    currentWidth: number;
    rafId: number;
  } | null>(null);

  const handlePointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const current = Math.round(paneRef.current?.getBoundingClientRect().width ?? width);
    dragRef.current = { startX: e.clientX, startWidth: current, currentWidth: current, rafId: 0 };
    onResizingChange(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [onResizingChange, width]);

  const handlePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const ceiling = Math.max(minWidth, maxWidth);
    const next = Math.round(Math.max(minWidth, Math.min(ceiling, drag.startWidth + (e.clientX - drag.startX))));
    if (next === drag.currentWidth) return;
    drag.currentWidth = next;
    if (drag.rafId === 0) {
      drag.rafId = requestAnimationFrame(() => {
        if (!dragRef.current) return;
        dragRef.current.rafId = 0;
        drawerRef.current?.style.setProperty("--pp-list-rail-width", `${dragRef.current.currentWidth}px`);
      });
    }
  }, [maxWidth, minWidth]);

  const finishResize = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (drag.rafId !== 0) cancelAnimationFrame(drag.rafId);
    const finalWidth = drag.currentWidth;
    dragRef.current = null;
    drawerRef.current?.style.setProperty("--pp-list-rail-width", `${finalWidth}px`);
    onResizeWidth(finalWidth);
    onResizingChange(false);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, [onResizeWidth, onResizingChange]);

  useEffect(() => () => {
    if (dragRef.current) {
      if (dragRef.current.rafId !== 0) cancelAnimationFrame(dragRef.current.rafId);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    }
  }, []);

  return (
    <div
      ref={drawerRef}
      className="pp-list-rail-drawer"
      data-open={open || undefined}
      data-resizing={resizing || undefined}
      aria-hidden={!open || undefined}
      style={{ "--pp-list-rail-width": `${width}px` } as CSSProperties}
    >
      <aside
        ref={paneRef}
        className={className ? `pp-list-rail-pane ${className}` : "pp-list-rail-pane"}
        aria-label={ariaLabel}
      >
        {header && <div className="pp-list-rail-head">{header}</div>}
        <div className={bodyLayout === "split" ? "pp-list-rail-body-split" : "pp-list-rail-scroll"}>{children}</div>
        {footer && <div className="pp-list-rail-foot">{footer}</div>}
        <div
          className="pp-list-rail-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label={`拖拽调节${ariaLabel}宽度`}
          title="拖拽调节宽度，双击恢复默认"
          data-dragging={resizing || undefined}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishResize}
          onPointerCancel={finishResize}
          onDoubleClick={onResetWidth}
        />
      </aside>
    </div>
  );
});
