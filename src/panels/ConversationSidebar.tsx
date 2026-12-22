import { usePublishSidebarSource, type WorkbenchSource } from "./workbench-context";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Tooltip } from "../../packages/ui/index.js";
import "../../packages/ui/tooltip.css";
import { useI18n } from "../shared/i18n";
import { CONVERSATION_STREAM_MIN_WIDTH } from "./pane-layout";

export interface ConversationSidebarExtensionContext {
  open: boolean;
  active: boolean;
  fullscreen: boolean;
  isSplitView: boolean;
  usesExternalHeader: boolean;
}

export interface ConversationSidebarExtension {
  /** Undefined uses the visible panel, null opts out (e.g. an empty browser). */
  workbenchSource?: WorkbenchSource | null;
  id: string;
  label: string;
  badge?: number;
  statusDot?: {
    tone: "warn" | "ready" | "busy";
    label: string;
  };
  onReselect?: () => void;
  onEscape?: () => boolean;
  renderHeaderActions?: (ctx: ConversationSidebarExtensionContext) => ReactNode;
  renderContent: (ctx: ConversationSidebarExtensionContext) => ReactNode;
}

export interface ConversationSidebarProps {
  onWorkbenchSourceChange?: (source: WorkbenchSource | null) => void;
  contextLabel: string;
  extensions: readonly ConversationSidebarExtension[];
  activeExtensionId?: string;
  onActiveExtensionChange?: (id: string) => void;
  /** Optional portal slot inside DeskHeader so tabs and extension actions live in the unified topbar. */
  headerSlot?: HTMLElement | null;
  /** Whether the sidebar drawer is currently open (kept mounted while false for smooth collapse animation). */
  open?: boolean;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  onWidthChange?: (nextWidth: number) => void;
  onResizingChange?: (resizing: boolean) => void;
  onResetWidth?: () => void;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
}

export function SidebarRefreshGlyph({ spinning }: { spinning?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className={spinning ? "pp-ws-spin" : undefined}
      width="14.5"
      height="14.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M13.2 8a5.2 5.2 0 1 1-1.45-3.6L13.2 5.8" />
      <path d="M13.2 2.8v3h-3" />
    </svg>
  );
}

export function SidebarFinderGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2.2 4.8A1.3 1.3 0 0 1 3.5 3.5h2.7l1.3 1.3h5a1.3 1.3 0 0 1 1.3 1.3v5.1a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.8Z" />
    </svg>
  );
}

export function SidebarChevronRightGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6.2 3.7 10.5 8l-4.3 4.3" />
    </svg>
  );
}

export function SidebarArrowLeftGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="13.5"
      height="13.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12.5 8H3.8M7.5 4.2 3.7 8l3.8 3.8" />
    </svg>
  );
}

export function SidebarSettingsGlyph() {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2.2v1.5m0 8.6v1.5M2.2 8h1.5m8.6 0h1.5M3.9 3.9l1.1 1.1m6 6 1.1 1.1M12.1 3.9 11 5m-6 6-1.1 1.1" />
    </svg>
  );
}

export function SidebarInlineBackButton({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <Tooltip content={label} placement="down" renderAnchor={(props) => (
      <button
        {...props}
        type="button"
        className="pp-ws-preview-back"
        aria-label={label}
        onClick={onClick}
      >
        <SidebarArrowLeftGlyph />
      </button>
    )} />
  );
}

function ExpandFullscreenGlyph({ expanded }: { expanded: boolean }) {
  return expanded ? (
    <svg
      aria-hidden="true"
      width="14.5"
      height="14.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6.4 2.8v3.6H2.8M9.6 13.2V9.6h3.6M2.8 2.8l3.6 3.6M13.2 13.2l-3.6-3.6" />
    </svg>
  ) : (
    <svg
      aria-hidden="true"
      width="14.5"
      height="14.5"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M9.6 2.8h3.6v3.6M6.4 13.2H2.8V9.6M13.2 2.8l-4 4M2.8 13.2l4-4" />
    </svg>
  );
}

export interface ConversationSidebarToggleProps {
  open: boolean;
  onToggle: () => void;
  ariaLabelOpen?: string;
  ariaLabelClose?: string;
  attentionDot?: boolean;
}

export function ConversationSidebarToggle({
  open,
  onToggle,
  ariaLabelOpen,
  ariaLabelClose,
  attentionDot = false,
}: ConversationSidebarToggleProps) {
  const { tr } = useI18n();
  const resolvedOpenLabel = ariaLabelOpen ?? tr("展开侧栏", "Expand sidebar");
  const resolvedCloseLabel = ariaLabelClose ?? tr("收起侧栏", "Collapse sidebar");
  return (
    <Tooltip content={open ? tr("收起侧栏", "Collapse sidebar") : tr("展开侧栏", "Expand sidebar")} placement="down" renderAnchor={(props) => (
      <button
        {...props}
        type="button"
        className="pp-topbar-icon-btn"
        data-active={open || undefined}
        aria-pressed={open}
        aria-label={open ? resolvedCloseLabel : resolvedOpenLabel}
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
              d="M10.25 3.4h1.3c1.05 0 1.55.45 1.55 1.55v6.1c0 1.1-.5 1.55-1.55 1.55h-1.3V3.4Z"
              fill="currentColor"
              fillOpacity="0.16"
              stroke="none"
            />
          )}
          <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2.2" />
          <path d="M10.25 2.75v10.5" />
        </svg>
        {attentionDot && !open && (
          <span className="pp-topbar-btn-dot" aria-hidden="true" />
        )}
      </button>
    )} />
  );
}

export interface ConversationSidebarDrawerProps {
  open: boolean;
  fullscreen?: boolean;
  resizing?: boolean;
  children: ReactNode;
}

export function ConversationSidebarDrawer({
  open,
  fullscreen = false,
  resizing = false,
  children,
}: ConversationSidebarDrawerProps) {
  return (
    <div
      className="pp-ws-drawer"
      data-open={open || undefined}
      data-fullscreen={(open && fullscreen) || undefined}
      data-resizing={resizing || undefined}
      aria-hidden={!open || undefined}
    >
      {children}
    </div>
  );
}

export interface UseConversationSidebarOptions {
  widthStorageKey: string;
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  defaultExtensionId: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  activeExtensionId?: string;
  onActiveExtensionChange?: (extensionId: string) => void;
}

export function useConversationSidebar({
  widthStorageKey,
  defaultWidth = 360,
  minWidth = 280,
  maxWidth = Number.POSITIVE_INFINITY,
  defaultExtensionId,
  open: controlledOpen,
  onOpenChange,
  activeExtensionId: controlledExtensionId,
  onActiveExtensionChange,
}: UseConversationSidebarOptions) {
  const [open, setOpenState] = useState(false);
  const [activeExtensionId, setActiveExtensionIdState] = useState(defaultExtensionId);
  const [fullscreen, setFullscreen] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [headerSlotEl, setHeaderSlotEl] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(widthStorageKey));
      if (Number.isFinite(saved) && saved >= minWidth && (!Number.isFinite(maxWidth) || saved <= maxWidth)) {
        return Math.round(saved);
      }
    } catch { /* ignore */ }
    return defaultWidth;
  });

  const resolvedOpen = controlledOpen ?? open;
  const resolvedExtensionId = controlledExtensionId ?? activeExtensionId;

  const setOpen = useCallback((nextOpen: boolean) => {
    if (onOpenChange) onOpenChange(nextOpen);
    else setOpenState(nextOpen);
    if (!nextOpen) setFullscreen(false);
  }, [onOpenChange]);

  const setActiveExtensionId = useCallback((nextId: string) => {
    if (onActiveExtensionChange) onActiveExtensionChange(nextId);
    else setActiveExtensionIdState(nextId);
  }, [onActiveExtensionChange]);

  const openExtension = useCallback((extensionId: string) => {
    setActiveExtensionId(extensionId);
    setOpen(true);
  }, [setActiveExtensionId, setOpen]);

  const persistWidth = useCallback((nextWidth: number, ceiling = maxWidth) => {
    const upper = typeof ceiling === "number" && Number.isFinite(ceiling)
      ? Math.max(minWidth, ceiling)
      : Number.POSITIVE_INFINITY;
    const clamped = Math.round(Math.max(minWidth, Math.min(upper, nextWidth)));
    setWidth(clamped);
    try {
      localStorage.setItem(widthStorageKey, String(clamped));
    } catch { /* ignore */ }
  }, [maxWidth, minWidth, widthStorageKey]);

  const resetWidth = useCallback((ceiling = maxWidth) => {
    persistWidth(defaultWidth, ceiling);
  }, [defaultWidth, maxWidth, persistWidth]);

  const toggleFullscreen = useCallback(() => {
    setFullscreen((prev) => !prev);
  }, []);

  return {
    open: resolvedOpen,
    setOpen,
    activeExtensionId: resolvedExtensionId,
    setActiveExtensionId,
    openExtension,
    fullscreen,
    setFullscreen,
    toggleFullscreen,
    resizing,
    setResizing,
    width,
    persistWidth,
    resetWidth,
    headerSlotEl,
    setHeaderSlotEl,
  };
}

export const ConversationSidebar = memo(function ConversationSidebar({
  onWorkbenchSourceChange,
  contextLabel,
  extensions,
  activeExtensionId: controlledExtensionId,
  onActiveExtensionChange,
  headerSlot,
  open = true,
  width,
  minWidth = 280,
  maxWidth,
  onWidthChange,
  onResizingChange,
  onResetWidth,
  fullscreen = false,
  onToggleFullscreen,
}: ConversationSidebarProps) {
  const { tr } = useI18n();
  const [uncontrolledExtId, setUncontrolledExtId] = useState<string>(extensions[0]?.id ?? "");
  const requestedId = controlledExtensionId ?? uncontrolledExtId;

  const activeExtension = useMemo(
    () => extensions.find((ext) => ext.id === requestedId) ?? extensions[0] ?? null,
    [extensions, requestedId],
  );
  const resolvedActiveId = activeExtension?.id ?? "";
  const activeTabRef = useRef<HTMLButtonElement>(null);

  // The action area can grow after a tool opens, narrowing the tabs even if
  // the selected tab and sidebar width are unchanged. Only scroll this row.
  useLayoutEffect(() => {
    const tab = activeTabRef.current;
    const row = tab?.parentElement;
    if (!open || !tab || !row) return;
    const revealTab = () => {
      const bounds = row.getBoundingClientRect();
      const selected = tab.getBoundingClientRect();
      if (!bounds.width) return;
      if (selected.left < bounds.left) row.scrollLeft -= Math.ceil(bounds.left - selected.left);
      else if (selected.right > bounds.right) row.scrollLeft += Math.ceil(selected.right - bounds.right);
    };
    revealTab();
    const observer = new ResizeObserver(revealTab);
    observer.observe(row);
    return () => observer.disconnect();
  }, [open, resolvedActiveId, headerSlot]);

  const selectExtension = useCallback((nextId: string) => {
    if (onActiveExtensionChange) onActiveExtensionChange(nextId);
    else setUncontrolledExtId(nextId);
  }, [onActiveExtensionChange]);

  const asideRef = useRef<HTMLElement>(null);
  usePublishSidebarSource(asideRef, !open || !activeExtension ? null
    : activeExtension.workbenchSource === undefined ? {
        key: activeExtension.id, label: activeExtension.label, kind: activeExtension.id.split(":")[0],
      } : activeExtension.workbenchSource, onWorkbenchSourceChange);
  const dragStateRef = useRef<{
    pointerId: number;
    oldCursor: string;
    oldUserSelect: string;
    startX: number;
    startWidth: number;
    currentWidth: number;
    drawerEl: HTMLElement | null;
    rafId: number;
  } | null>(null);
  const [draggingResize, setDraggingResize] = useState(false);

  const isSplitView = Boolean(fullscreen);
  const canResize = Boolean(onWidthChange && !fullscreen);
  const usesExternalHeader = headerSlot !== undefined;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (asideRef.current?.querySelector('[data-ws-popover="open"]')) return;
      if (
        document.fullscreenElement
        || (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement
      ) {
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (fullscreen && onToggleFullscreen) {
        e.preventDefault();
        e.stopPropagation();
        onToggleFullscreen();
        return;
      }
      if (activeExtension?.onEscape?.()) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, fullscreen, onToggleFullscreen, activeExtension]);

  const handleResizePointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (!onWidthChange || fullscreen || e.button !== 0 || dragStateRef.current) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const currentWidth = Math.round(asideRef.current?.getBoundingClientRect().width ?? width ?? 360);
    const drawerEl = asideRef.current?.closest<HTMLElement>(".pp-ws-drawer") ?? null;
    dragStateRef.current = {
      pointerId: e.pointerId,
      oldCursor: document.body.style.cursor,
      oldUserSelect: document.body.style.userSelect,
      startX: e.clientX,
      startWidth: currentWidth,
      currentWidth,
      drawerEl,
      rafId: 0,
    };
    setDraggingResize(true);
    onResizingChange?.(true);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, [onWidthChange, onResizingChange, fullscreen, width]);

  const handleResizePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId || !onWidthChange) return;
    const delta = drag.startX - e.clientX;
    const fallbackMax = Math.max(minWidth, Math.round(window.innerWidth - CONVERSATION_STREAM_MIN_WIDTH));
    const ceiling = typeof maxWidth === "number" && Number.isFinite(maxWidth)
      ? Math.max(minWidth, Math.round(maxWidth))
      : fallbackMax;
    const next = Math.round(Math.max(minWidth, Math.min(ceiling, drag.startWidth + delta)));
    if (next === drag.currentWidth) return;
    drag.currentWidth = next;
    if (drag.drawerEl) {
      if (drag.rafId === 0) {
        drag.rafId = requestAnimationFrame(() => {
          const active = dragStateRef.current;
          if (!active) return;
          active.rafId = 0;
          active.drawerEl?.style.setProperty("--pp-ws-sidebar-width", `${active.currentWidth}px`);
        });
      }
    } else {
      onWidthChange(next);
    }
  }, [maxWidth, minWidth, onWidthChange]);

  const finishResizeDrag = useCallback((e?: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || (e && drag.pointerId !== e.pointerId)) return;
    if (e?.type === "pointerup") handleResizePointerMove(e);
    if (drag.rafId !== 0) cancelAnimationFrame(drag.rafId);
    dragStateRef.current = null;
    document.body.style.cursor = drag.oldCursor;
    document.body.style.userSelect = drag.oldUserSelect;
    drag.drawerEl?.style.removeProperty("--pp-ws-sidebar-width");
    onWidthChange?.(drag.currentWidth);
    setDraggingResize(false);
    onResizingChange?.(false);
    if (e?.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, [handleResizePointerMove, onResizingChange, onWidthChange]);

  // Width limits and callbacks may change mid-drag. Only finish on a real
  // interruption, never because a parent supplied an updated callback.
  const finishRef = useRef(finishResizeDrag);
  finishRef.current = finishResizeDrag;
  useEffect(() => {
    if (!open || !canResize) return;
    const stop = () => finishRef.current();
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("blur", stop);
      stop();
    };
  }, [open, canResize]);

  const extensionCtx = useMemo<ConversationSidebarExtensionContext>(() => ({
    open,
    active: true,
    fullscreen,
    isSplitView,
    usesExternalHeader,
  }), [open, fullscreen, isSplitView, usesExternalHeader]);

  const barControls = (
    <>
      <div className="pp-ws-tabs" role="tablist" aria-label={tr("侧栏扩展", "Sidebar extensions")}>
        {extensions.map((ext) => {
          const isSelected = ext.id === resolvedActiveId;
          return (
            <button
              key={ext.id}
              ref={isSelected ? activeTabRef : undefined}
              type="button"
              role="tab"
              aria-selected={isSelected}
              className="pp-ws-tab"
              onClick={() => {
                if (isSelected) {
                  ext.onReselect?.();
                }
                selectExtension(ext.id);
              }}
            >
              <span>{ext.label}</span>
              {typeof ext.badge === "number" && ext.badge > 0 && (
                <span className="pp-ws-tab-num">{ext.badge}</span>
              )}
              {ext.statusDot && (
                <span
                  className="pp-dot"
                  data-state={ext.statusDot.tone}
                  aria-label={ext.statusDot.label}
                />
              )}
            </button>
          );
        })}
      </div>

      {usesExternalHeader && (
        <div className="pp-shell-drag-spacer" data-tauri-drag-region aria-hidden="true" />
      )}

      <div className="pp-ws-bar-actions">
        {activeExtension?.renderHeaderActions?.(extensionCtx)}
        {onToggleFullscreen && (
          <Tooltip content={fullscreen ? tr("退出全屏 (Esc)", "Exit fullscreen (Esc)") : tr("全屏展开", "Expand fullscreen")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
              data-ws-fullscreen-btn="true"
              data-active={fullscreen || undefined}
              aria-pressed={fullscreen}
              aria-label={fullscreen ? tr("退出全屏", "Exit fullscreen") : tr("全屏展开", "Expand fullscreen")}
              onClick={onToggleFullscreen}
            >
              <ExpandFullscreenGlyph expanded={fullscreen} />
            </button>
          )} />
        )}
      </div>
    </>
  );

  return (
    <aside
      ref={asideRef}
      className="pp-ws-sidebar"
      data-fullscreen={fullscreen || undefined}
      data-split={isSplitView || undefined}
      aria-label={tr("{contextLabel} 侧栏", "{contextLabel} sidebar", { contextLabel })}
    >
      {usesExternalHeader && headerSlot && createPortal(barControls, headerSlot)}

      {canResize && (
        <div
          className="pp-ws-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label={tr("拖拽调节侧栏宽度", "Drag to resize sidebar width")}
          title={tr("拖拽调节宽度，双击恢复默认", "Drag to resize, double-click to reset")}
          data-dragging={draggingResize || undefined}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={finishResizeDrag}
          onPointerCancel={finishResizeDrag}
          onLostPointerCapture={finishResizeDrag}
          onDoubleClick={() => onResetWidth?.()}
        />
      )}

      {!usesExternalHeader && (
        <div className="pp-ws-inline-bar">
          {barControls}
        </div>
      )}

      {activeExtension?.renderContent(extensionCtx)}
    </aside>
  );
});
