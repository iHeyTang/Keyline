import {
  memo, useCallback, useEffect, useMemo, useRef, useState,
  type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode,
} from "react";
import { Tooltip } from "../../packages/ui/index.js";
import { useWindowsWorkspaceLayout } from "./windows-workspace";
import { useI18n } from "../shared/i18n";
import {
  isMobileWebViewport,
  MOBILE_LIST_RAIL_OPEN_EVENT,
  MOBILE_NAV_OPEN_EVENT,
  shouldCloseMobileListRailOnClick,
  useMobileWebViewport,
} from "../shared/mobile-web";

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

function readPersistedRailOpen(openStorageKey: string, defaultOpen: boolean): boolean {
  try {
    const saved = localStorage.getItem(openStorageKey);
    if (saved === "0") return false;
    if (saved === "1") return true;
  } catch { /* ignore */ }
  return defaultOpen;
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
  const isMobileWeb = useMobileWebViewport();
  const single = useWindowsWorkspaceLayout() === "single";
  // A narrow list is a transient page. Never overwrite the saved desktop split.
  const [listPage, setListPage] = useState(false);
  useEffect(() => { if (!single) setListPage(false); }, [single]);
  const [open, setOpenState] = useState<boolean>(() => {
    if (isMobileWebViewport()) return false;
    return readPersistedRailOpen(openStorageKey, defaultOpen);
  });

  const prevMobileWebRef = useRef(isMobileWeb);
  useEffect(() => {
    if (prevMobileWebRef.current === isMobileWeb) return;
    prevMobileWebRef.current = isMobileWeb;
    if (isMobileWeb) {
      setOpenState(false);
    } else {
      setOpenState(readPersistedRailOpen(openStorageKey, defaultOpen));
    }
  }, [isMobileWeb, openStorageKey, defaultOpen]);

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
    if (single) return setListPage(next);
    setOpenState(next);
    if (isMobileWebViewport()) {
      if (next) {
        window.dispatchEvent(new CustomEvent(MOBILE_LIST_RAIL_OPEN_EVENT));
      }
      return;
    }
    try { localStorage.setItem(openStorageKey, next ? "1" : "0"); } catch { /* ignore */ }
  }, [openStorageKey, single]);

  const toggle = useCallback(() => {
    if (single) return setListPage((prev) => !prev);
    setOpenState((prev) => {
      const next = !prev;
      if (isMobileWebViewport()) {
        if (next) {
          window.dispatchEvent(new CustomEvent(MOBILE_LIST_RAIL_OPEN_EVENT));
        }
        return next;
      }
      try { localStorage.setItem(openStorageKey, next ? "1" : "0"); } catch { /* ignore */ }
      return next;
    });
  }, [openStorageKey, single]);

  useEffect(() => {
    if (!isMobileWeb) return;
    const onPrimaryNavOpen = () => setOpenState(false);
    window.addEventListener(MOBILE_NAV_OPEN_EVENT, onPrimaryNavOpen);
    return () => window.removeEventListener(MOBILE_NAV_OPEN_EVENT, onPrimaryNavOpen);
  }, [isMobileWeb]);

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
    open: single ? listPage : open,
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
    single,
    listPage,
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
  label,
  className,
}: {
  open: boolean;
  onToggle: () => void;
  label?: string;
  className?: string;
}) {
  const { tr } = useI18n();
  const resolvedLabel = label ?? tr("列表", "list");
  const single = useWindowsWorkspaceLayout() === "single";
  if (single) {
    return (
      <button type="button" className="pp-win-list-toggle" onClick={onToggle}
        aria-expanded={open} aria-label={open ? tr("返回详情", "Back to details") : tr("返回{label}", "Back to {label}", { label: resolvedLabel })}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
          strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m9.5 3-5 5 5 5" />
        </svg>
        {open ? tr("返回", "Back") : resolvedLabel}
      </button>
    );
  }
  const tip = open
    ? tr("收起{label}", "Collapse {label}", { label: resolvedLabel })
    : tr("展开{label}", "Expand {label}", { label: resolvedLabel });
  return (
    <Tooltip
      content={tip}
      placement="down"
      renderAnchor={(props) => (
        <button
          {...props}
          type="button"
          className={className ? `pp-topbar-icon-btn pp-list-rail-toggle ${className}` : "pp-topbar-icon-btn pp-list-rail-toggle"}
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
  onRequestClose,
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
  onRequestClose?: () => void;
  ariaLabel: string;
  className?: string;
  bodyLayout?: "scroll" | "split";
  header?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const { tr } = useI18n();
  const isMobileWeb = useMobileWebViewport();
  const single = useWindowsWorkspaceLayout() === "single";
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

  useEffect(() => {
    if ((!isMobileWeb && !single) || !open || !onRequestClose) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (single && (event.isComposing || event.defaultPrevented || document.querySelector('[aria-modal="true"]'))) return;
      onRequestClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isMobileWeb, single, open, onRequestClose]);

  return (
    <>
      {isMobileWeb && open && (
        <div
          className="pp-list-rail-mobile-backdrop"
          onClick={() => onRequestClose?.()}
          aria-hidden="true"
        />
      )}
      <div
        ref={drawerRef}
        className="pp-list-rail-drawer"
        data-open={open || undefined}
        data-resizing={resizing || undefined}
        data-mobile-overlay={isMobileWeb || undefined}
        aria-hidden={!open || undefined}
        style={isMobileWeb ? undefined : ({ "--pp-list-rail-width": `${width}px` } as CSSProperties)}
      >
        <aside
          ref={paneRef}
          className={className ? `pp-list-rail-pane ${className}` : "pp-list-rail-pane"}
          aria-label={ariaLabel}
          onClick={(event) => {
            if (single && open && onRequestClose && (event.target as Element).closest(
              ".pp-rail-item-btn, .pp-conv-row, .pp-ext-rail-item, .pp-rail-matter-btn",
            )) {
              onRequestClose();
              return;
            }
            if (!isMobileWeb || !open || !onRequestClose) return;
            const target = event.target as HTMLElement | null;
            if (shouldCloseMobileListRailOnClick(target)) {
              window.setTimeout(() => onRequestClose(), 60);
            }
          }}
        >
          {header && <div className="pp-list-rail-head">{header}</div>}
          <div className={bodyLayout === "split" ? "pp-list-rail-body-split" : "pp-list-rail-scroll"}>{children}</div>
          {footer && <div className="pp-list-rail-foot">{footer}</div>}
          <div
            className="pp-list-rail-resize-handle"
            role="separator"
            aria-orientation="vertical"
            aria-label={tr("拖拽调节{label}宽度", "Drag to resize {label}", { label: ariaLabel })}
            title={tr("拖拽调节宽度，双击恢复默认", "Drag to resize; double-click to reset")}
            data-dragging={resizing || undefined}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishResize}
            onPointerCancel={finishResize}
            onDoubleClick={onResetWidth}
          />
        </aside>
      </div>
    </>
  );
});

export interface DeskRailSectionHeaderProps {
  title: ReactNode;
  count?: number;
  leading?: ReactNode;
  trailing?: ReactNode;
  collapsible?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
  hasActiveChild?: boolean;
  className?: string;
  titleClassName?: string;
  titleAttr?: string;
}

export function DeskRailSectionHeader({
  title,
  count,
  leading,
  trailing,
  collapsible = false,
  expanded = false,
  onToggle,
  hasActiveChild = false,
  className,
  titleClassName,
  titleAttr,
}: DeskRailSectionHeaderProps) {
  const titleCls = titleClassName
    ? `pp-rail-section-title ${titleClassName}`
    : "pp-rail-section-title";

  if (collapsible) {
    const cls = className ? `pp-rail-section-head is-collapsible ${className}` : "pp-rail-section-head is-collapsible";
    return (
      <button
        type="button"
        className={cls}
        aria-expanded={expanded}
        data-expanded={expanded || undefined}
        data-has-active={(!expanded && hasActiveChild) || undefined}
        title={titleAttr}
        onClick={onToggle}
      >
        <svg
          className="pp-rail-section-chevron"
          data-expanded={expanded || undefined}
          width="10.5"
          height="10.5"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M4.2 2.4 7.8 6 4.2 9.6" />
        </svg>
        {leading}
        <span className={titleCls}>{title}</span>
        {count !== undefined && count > 0 && (
          <span className="pp-rail-section-count">{count}</span>
        )}
        {trailing}
      </button>
    );
  }

  const cls = className ? `pp-rail-section-head ${className}` : "pp-rail-section-head";
  return (
    <div className={cls} title={titleAttr}>
      {leading}
      <span className={titleCls}>{title}</span>
      {count !== undefined && count > 0 && (
        <span className="pp-rail-section-count">{count}</span>
      )}
      {trailing}
    </div>
  );
}

export interface DeskRailItemProps {
  icon?: ReactNode;
  label: ReactNode;
  subtitle?: ReactNode;
  trailing?: ReactNode;
  hoverActions?: ReactNode;
  keepActionsVisible?: boolean;
  active?: boolean;
  muted?: boolean;
  compact?: boolean;
  ariaCurrent?: "page" | "true";
  ariaPressed?: boolean;
  title?: string;
  onClick: () => void;
  className?: string;
  buttonClassName?: string;
  actionsClassName?: string;
}

export function DeskRailItem({
  icon,
  label,
  subtitle,
  trailing,
  hoverActions,
  keepActionsVisible = false,
  active = false,
  muted = false,
  compact = false,
  ariaCurrent,
  ariaPressed,
  title,
  onClick,
  className,
  buttonClassName,
  actionsClassName,
}: DeskRailItemProps) {
  const hasSubtitle = Boolean(subtitle);
  const rowCls = className ? `pp-rail-item ${className}` : "pp-rail-item";
  const btnCls = buttonClassName ? `pp-rail-item-btn ${buttonClassName}` : "pp-rail-item-btn";
  const actCls = actionsClassName ? `pp-rail-item-actions ${actionsClassName}` : "pp-rail-item-actions";

  return (
    <div
      className={rowCls}
      data-active={active || undefined}
      data-muted={muted || undefined}
      data-compact={compact || undefined}
      data-has-sub={hasSubtitle || undefined}
      data-pinned-action={keepActionsVisible || undefined}
    >
      <button
        type="button"
        className={btnCls}
        aria-current={ariaCurrent}
        aria-pressed={ariaPressed}
        title={title}
        onClick={onClick}
      >
        {icon && (
          <span className="pp-rail-item-icon" aria-hidden="true">
            {icon}
          </span>
        )}
        <span className="pp-rail-item-copy">
          <span className="pp-rail-item-label">{label}</span>
          {hasSubtitle && <span className="pp-rail-item-sub">{subtitle}</span>}
        </span>
        {trailing && <span className="pp-rail-item-trailing">{trailing}</span>}
      </button>
      {hoverActions && (
        <div
          className={actCls}
          data-pinned-action={keepActionsVisible || undefined}
        >
          {hoverActions}
        </div>
      )}
    </div>
  );
}
