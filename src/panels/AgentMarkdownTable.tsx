import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../shared/i18n";
import {
  clampBleedOffsetForDrag,
  computeBleedLayout,
  computeFitColumnPercentages,
  computeResizedColumnWidths,
  DEFAULT_MARKDOWN_TABLE_ZOOM,
  MAX_MARKDOWN_TABLE_ZOOM,
  MIN_MARKDOWN_TABLE_ZOOM,
  readMarkdownTableLayoutMode,
  stepMarkdownTableZoom,
  writeMarkdownTableLayoutMode,
  type MarkdownTableLayoutMode,
} from "./markdown-table-layout";
import "./agent-markdown-table.css";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

const STREAM_BOUNDS_SELECTOR = [
  ".pp-task-thread-stream",
  ".agent-history",
  ".kl-share-shell",
  ".pw-read-scroll",
  ".pp-inbox-scroll",
].join(", ");

// Containers whose children must never bleed past their column bounds (e.g. 2-col docs view)
const NON_BLEED_COLUMN_SELECTOR = ".kl-share-doc-view";

interface BleedBoundsInfo {
  element: HTMLElement;
  isStreamContainer: boolean;
  safeLeft: number;
  safeRight: number;
}

function isHorizontalClippingOverflow(value: string): boolean {
  return value === "hidden" || value === "clip" || value === "auto" || value === "scroll";
}

function findBleedBounds(shellEl: HTMLElement): BleedBoundsInfo {
  let cursor = shellEl.parentElement;
  while (cursor && cursor !== document.body && cursor !== document.documentElement) {
    const style = window.getComputedStyle(cursor);
    if (cursor.matches(NON_BLEED_COLUMN_SELECTOR)) {
      const padLeft = Math.max(0, Number.parseFloat(style.paddingLeft) || 0);
      const padRight = Math.max(0, Number.parseFloat(style.paddingRight) || 0);
      return {
        element: cursor,
        isStreamContainer: false,
        safeLeft: Math.ceil(padLeft),
        safeRight: Math.ceil(padRight),
      };
    }

    const isStream = cursor.matches(STREAM_BOUNDS_SELECTOR);
    if (isStream) {
      const baseGutter = cursor.clientWidth < 640 ? 12 : 24;
      const isWikiScroll = cursor.matches(".pw-read-scroll");
      let safeLeft = isWikiScroll
        ? Math.max(baseGutter, Math.ceil(Number.parseFloat(style.paddingLeft) || 0))
        : baseGutter;
      const safeRight = isWikiScroll
        ? Math.max(baseGutter, Math.ceil(Number.parseFloat(style.paddingRight) || 0))
        : baseGutter;
      const parent = cursor.parentElement;
      const navMarks = parent?.querySelector<HTMLElement>(":scope > .conversation-nav .conversation-nav-marks");
      if (navMarks) {
        const navRect = navMarks.getBoundingClientRect();
        const boundsRect = cursor.getBoundingClientRect();
        const navInset = Math.max(0, navRect.right - boundsRect.left);
        if (navInset > 0) {
          safeLeft = Math.max(safeLeft, Math.ceil(navInset) + 10);
        }
      }
      return {
        element: cursor,
        isStreamContainer: true,
        safeLeft,
        safeRight,
      };
    }

    if (isHorizontalClippingOverflow(style.overflowX)) {
      const padLeft = Math.max(0, Number.parseFloat(style.paddingLeft) || 0);
      const padRight = Math.max(0, Number.parseFloat(style.paddingRight) || 0);
      return {
        element: cursor,
        isStreamContainer: false,
        safeLeft: Math.ceil(padLeft),
        safeRight: Math.ceil(padRight),
      };
    }

    cursor = cursor.parentElement;
  }

  const root = document.documentElement;
  const fallbackGutter = root.clientWidth < 640 ? 12 : 24;
  return {
    element: root,
    isStreamContainer: true,
    safeLeft: fallbackGutter,
    safeRight: fallbackGutter,
  };
}

function getHeaderCells(tableEl: HTMLTableElement): HTMLTableCellElement[] {
  const theadRow = tableEl.tHead?.rows?.[0];
  if (theadRow && theadRow.cells.length > 0) {
    return Array.from(theadRow.cells);
  }
  const firstRow = tableEl.rows?.[0];
  return firstRow ? Array.from(firstRow.cells) : [];
}

function getBodyRowCount(tableEl: HTMLTableElement): number {
  let count = 0;
  for (let i = 0; i < tableEl.tBodies.length; i += 1) {
    count += tableEl.tBodies[i]!.rows.length;
  }
  if (count === 0 && !tableEl.tHead && tableEl.rows.length > 1) {
    return tableEl.rows.length - 1;
  }
  return count;
}

function ScrollModeIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M5 8h6M6.8 6.2 5 8l1.8 1.8M9.2 6.2 11 8l-1.8 1.8" />
    </svg>
  );
}

function FitModeIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 3v10M13.5 3v10" />
      <path d="M5.5 8h5M7.2 6.2 5.4 8l1.8 1.8M8.8 6.2 10.6 8l-1.8 1.8" />
    </svg>
  );
}

function BleedModeIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5.2 3.2v9.6M10.8 3.2v9.6" opacity="0.42" />
      <path d="M1.8 8h3.4M3.5 6.2 1.7 8l1.8 1.8M14.2 8h-3.4M12.5 6.2 14.3 8l-1.8 1.8" />
    </svg>
  );
}

function ResetWidthIcon() {
  return (
    <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.2 7.5A4.8 4.8 0 1 1 4.8 11.4" />
      <path d="M3.2 4.3v3.2h3.2" />
    </svg>
  );
}

function ExpandTableIcon() {
  return (
    <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.8 2.5h3.7v3.7M6.2 13.5H2.5V9.8" />
      <path d="M13.3 2.7 9.2 6.8M2.7 13.3l4.1-4.1" />
    </svg>
  );
}

function CloseModalIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
      <path d="m4 4 8 8M12 4l-8 8" />
    </svg>
  );
}

interface DragSession {
  pointerId: number;
  columnIndex: number;
  startX: number;
  startWidths: number[];
  containerWidth: number;
  startBleedOffset: number;
  mode: MarkdownTableLayoutMode;
  cleanupWindowListeners: () => void;
}

function attachWindowDragGuard(onRelease: () => void): () => void {
  const handleRelease = () => onRelease();
  window.addEventListener("pointerup", handleRelease);
  window.addEventListener("pointercancel", handleRelease);
  window.addEventListener("blur", handleRelease);
  return () => {
    window.removeEventListener("pointerup", handleRelease);
    window.removeEventListener("pointercancel", handleRelease);
    window.removeEventListener("blur", handleRelease);
  };
}

interface ExpandedTableModalProps {
  children?: ReactNode;
  initialColWidths: number[] | null;
  initialMode: "scroll" | "fit";
  metaSummary: string;
  previewAppearance?: string;
  onClose: () => void;
}

function ExpandedTableModal({
  children,
  initialColWidths,
  initialMode,
  metaSummary,
  previewAppearance,
  onClose,
}: ExpandedTableModalProps) {
  const { tr } = useI18n();
  const [modalMode, setModalMode] = useState<"scroll" | "fit">(initialMode);
  const [modalColWidths, setModalColWidths] = useState<number[] | null>(() => (
    initialColWidths ? [...initialColWidths] : null
  ));
  const [zoom, setZoom] = useState(DEFAULT_MARKDOWN_TABLE_ZOOM);
  const [colEdges, setColEdges] = useState<number[]>([]);
  const [headHeight, setHeadHeight] = useState(34);
  const [activeDragCol, setActiveDragCol] = useState<number | null>(null);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef<DragSession | null>(null);
  const modalModeRef = useRef<"scroll" | "fit">(modalMode);
  modalModeRef.current = modalMode;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const colWidthsRef = useRef<number[] | null>(modalColWidths);
  colWidthsRef.current = modalColWidths;

  const finishDrag = useCallback(() => {
    const active = dragRef.current;
    if (!active) return;
    dragRef.current = null;
    active.cleanupWindowListeners();
    setActiveDragCol(null);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }, []);

  const syncModalGeometry = useCallback(() => {
    const scrollerEl = scrollerRef.current;
    const tableEl = tableRef.current;
    if (!scrollerEl || !tableEl) return;

    // Imperative delete-measure-set avoids ResizeObserver oscillation in fit mode
    if (modalModeRef.current === "fit" && !colWidthsRef.current) {
      delete scrollerEl.dataset.fitClamped;
      if (scrollerEl.clientWidth > 0 && tableEl.scrollWidth > scrollerEl.clientWidth + 1) {
        scrollerEl.dataset.fitClamped = "true";
      }
    } else {
      delete scrollerEl.dataset.fitClamped;
    }

    const headerCells = getHeaderCells(tableEl);
    if (colWidthsRef.current && headerCells.length > 0 && colWidthsRef.current.length !== headerCells.length) {
      finishDrag();
      setModalColWidths(null);
    }

    const tableRect = tableEl.getBoundingClientRect();
    const nextHeadHeight = Math.round(
      tableEl.tHead?.getBoundingClientRect().height
      || headerCells[0]?.getBoundingClientRect().height
      || 34,
    );
    setHeadHeight((prev) => (prev === nextHeadHeight ? prev : nextHeadHeight));

    const nextEdges = headerCells.map((cell) => {
      const rect = cell.getBoundingClientRect();
      return Math.round((rect.right - tableRect.left) * 2) / 2;
    });
    setColEdges((prev) => {
      if (prev.length === nextEdges.length && prev.every((v, idx) => Math.abs(v - nextEdges[idx]!) < 0.5)) {
        return prev;
      }
      return nextEdges;
    });
  }, [finishDrag]);

  useIsomorphicLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open && typeof dialog.showModal === "function") {
      try {
        dialog.showModal();
      } catch {
        dialog.setAttribute("open", "");
      }
    }
    syncModalGeometry();
    return () => {
      if (dialog.open && typeof dialog.close === "function") {
        dialog.close();
      }
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    syncModalGeometry();
  }, [children, modalMode, zoom, modalColWidths, syncModalGeometry]);

  useEffect(() => {
    closeBtnRef.current?.focus();
  }, []);

  useEffect(() => {
    const scrollerEl = scrollerRef.current;
    const tableEl = tableRef.current;
    if (!scrollerEl || !tableEl) return;
    let rafId = 0;
    const schedule = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncModalGeometry();
      });
    };
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    observer?.observe(scrollerEl);
    observer?.observe(tableEl);
    window.addEventListener("resize", schedule);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [syncModalGeometry]);

  useEffect(() => () => {
    finishDrag();
  }, [finishDrag]);

  const handleResizePointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>, columnIndex: number) => {
    if (e.button !== 0) return;
    const tableEl = tableRef.current;
    const scrollerEl = scrollerRef.current;
    if (!tableEl || !scrollerEl) return;

    const headerCells = getHeaderCells(tableEl);
    if (headerCells.length === 0 || columnIndex >= headerCells.length) return;
    if (modalModeRef.current === "fit" && columnIndex >= headerCells.length - 1) return;

    e.preventDefault();
    e.stopPropagation();

    const scale = modalModeRef.current === "scroll" ? zoomRef.current : 1;
    const startWidths = headerCells.map((cell) => Math.max(28, Math.round(cell.getBoundingClientRect().width / scale)));
    const cleanupWindowListeners = attachWindowDragGuard(finishDrag);
    dragRef.current = {
      pointerId: e.pointerId,
      columnIndex,
      startX: e.clientX,
      startWidths,
      containerWidth: Math.round(scrollerEl.clientWidth / scale),
      startBleedOffset: 0,
      mode: modalModeRef.current,
      cleanupWindowListeners,
    };

    setActiveDragCol(columnIndex);
    setModalColWidths(startWidths);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Window fallback guard handles release if pointer capture is unavailable
    }
  }, [finishDrag]);

  const handleResizePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.preventDefault();
    const scale = drag.mode === "scroll" ? zoomRef.current : 1;
    const nextWidths = computeResizedColumnWidths({
      mode: drag.mode,
      startWidths: drag.startWidths,
      columnIndex: drag.columnIndex,
      deltaX: (e.clientX - drag.startX) / scale,
      containerWidth: drag.containerWidth,
    });
    setModalColWidths(nextWidths);
  }, []);

  const handleResizePointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore capture release errors
    }
    finishDrag();
  }, [finishDrag]);

  const handleResizeKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>, columnIndex: number) => {
    if (e.key === "Enter" || e.key === "0") {
      e.preventDefault();
      e.stopPropagation();
      setModalColWidths(null);
      return;
    }
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const tableEl = tableRef.current;
    const scrollerEl = scrollerRef.current;
    if (!tableEl || !scrollerEl) return;

    const headerCells = getHeaderCells(tableEl);
    if (headerCells.length === 0 || columnIndex >= headerCells.length) return;
    if (modalModeRef.current === "fit" && columnIndex >= headerCells.length - 1) return;

    e.preventDefault();
    e.stopPropagation();
    const scale = modalModeRef.current === "scroll" ? zoomRef.current : 1;
    const step = ((e.shiftKey ? 40 : 16) * (e.key === "ArrowLeft" ? -1 : 1)) / scale;
    const startWidths = headerCells.map((cell) => Math.max(28, Math.round(cell.getBoundingClientRect().width / scale)));
    const nextWidths = computeResizedColumnWidths({
      mode: modalModeRef.current,
      startWidths,
      columnIndex,
      deltaX: step,
      containerWidth: Math.round(scrollerEl.clientWidth / scale),
    });
    setModalColWidths(nextWidths);
  }, []);

  const colgroupWidths = useMemo(() => {
    if (!modalColWidths || modalColWidths.length === 0) return null;
    if (modalMode === "fit") {
      return computeFitColumnPercentages(modalColWidths).map((pct) => `${pct.toFixed(4)}%`);
    }
    return modalColWidths.map((px) => `${Math.round(px * zoom)}px`);
  }, [modalColWidths, modalMode, zoom]);

  const tableInlineStyle = useMemo<CSSProperties | undefined>(() => {
    if (!modalColWidths || modalColWidths.length === 0) return undefined;
    if (modalMode === "fit") {
      return { width: "100%", tableLayout: "fixed" };
    }
    const totalPx = modalColWidths.reduce((acc, w) => acc + Math.round(w * zoom), 0);
    return { width: `${totalPx}px`, minWidth: "100%", tableLayout: "fixed" };
  }, [modalColWidths, modalMode, zoom]);

  const resizableEdgeCount = modalMode === "fit"
    ? Math.max(0, colEdges.length - 1)
    : colEdges.length;

  const zoomPercent = Math.round(zoom * 100);
  const canZoomOut = zoom > MIN_MARKDOWN_TABLE_ZOOM + 0.001;
  const canZoomIn = zoom < MAX_MARKDOWN_TABLE_ZOOM - 0.001;

  if (typeof document === "undefined") return null;

  return createPortal(
    <dialog
      ref={dialogRef}
      className="agent-md-table-modal-dialog"
      data-preview-appearance={previewAppearance}
      aria-label={tr("放大查看表格", "Expanded table view")}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="agent-md-table-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="agent-md-table-modal-head">
          <div className="agent-md-table-modal-title-group">
            <strong className="agent-md-table-modal-title">{tr("表格放大查看", "Table View")}</strong>
            {metaSummary && <span className="agent-md-table-meta">{metaSummary}</span>}
          </div>

          <div className="agent-md-table-modal-controls">
            {modalColWidths !== null && (
              <button
                type="button"
                className="agent-md-table-reset-btn"
                title={tr("恢复默认列宽", "Reset column widths")}
                onClick={() => setModalColWidths(null)}
              >
                <ResetWidthIcon />
                <span>{tr("重置列宽", "Reset")}</span>
              </button>
            )}

            <div className="agent-md-table-zoom-group" role="group" aria-label={tr("表格缩放", "Table zoom")}>
              <button
                type="button"
                className="agent-md-table-zoom-btn"
                data-zoom-action="out"
                disabled={!canZoomOut}
                aria-label={tr("缩小表格文字", "Zoom out")}
                title={tr("缩小", "Zoom out")}
                onClick={() => setZoom((z) => stepMarkdownTableZoom(z, -1))}
              >
                −
              </button>
              <button
                type="button"
                className="agent-md-table-zoom-value"
                data-zoom-action="reset"
                title={tr("点击重置为 100%", "Click to reset to 100%")}
                onClick={() => setZoom(DEFAULT_MARKDOWN_TABLE_ZOOM)}
              >
                {zoomPercent}%
              </button>
              <button
                type="button"
                className="agent-md-table-zoom-btn"
                data-zoom-action="in"
                disabled={!canZoomIn}
                aria-label={tr("放大表格文字", "Zoom in")}
                title={tr("放大", "Zoom in")}
                onClick={() => setZoom((z) => stepMarkdownTableZoom(z, 1))}
              >
                +
              </button>
            </div>

            <div
              className="agent-md-table-mode-group"
              role="radiogroup"
              aria-label={tr("弹窗表格宽度模式", "Expanded table width mode")}
            >
              <button
                type="button"
                role="radio"
                aria-checked={modalMode === "scroll"}
                data-modal-mode="scroll"
                data-active={modalMode === "scroll" ? "true" : undefined}
                className="agent-md-table-mode-btn"
                onClick={() => setModalMode("scroll")}
              >
                <ScrollModeIcon />
                <span className="agent-md-table-mode-label">{tr("横向滚动", "Scroll")}</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={modalMode === "fit"}
                data-modal-mode="fit"
                data-active={modalMode === "fit" ? "true" : undefined}
                className="agent-md-table-mode-btn"
                onClick={() => setModalMode("fit")}
              >
                <FitModeIcon />
                <span className="agent-md-table-mode-label">{tr("最大宽度", "Fit width")}</span>
              </button>
            </div>

            <button
              ref={closeBtnRef}
              type="button"
              className="agent-md-table-modal-close"
              aria-label={tr("关闭放大视图", "Close expanded view")}
              title={tr("关闭 (Esc)", "Close (Esc)")}
              onClick={onClose}
            >
              <CloseModalIcon />
            </button>
          </div>
        </div>

        <div
          ref={scrollerRef}
          className="agent-md-table-modal-body agent-markdown agent-markdown-table"
          data-layout-mode={modalMode}
          data-resized={modalColWidths !== null ? "true" : undefined}
          data-resizing={activeDragCol !== null ? "true" : undefined}
          style={{
            "--md-table-zoom": String(zoom),
            "--md-table-head-height": `${headHeight}px`,
          } as CSSProperties}
        >
          <div className="agent-md-table-canvas">
            <table ref={tableRef} style={tableInlineStyle}>
              {colgroupWidths && (
                <colgroup>
                  {colgroupWidths.map((width, idx) => (
                    <col key={idx} style={{ width }} />
                  ))}
                </colgroup>
              )}
              {children}
            </table>

            {resizableEdgeCount > 0 && (
              <div className="agent-md-table-resizers">
                {colEdges.slice(0, resizableEdgeCount).map((edgeX, colIdx) => {
                  const isLastEdge = colIdx === colEdges.length - 1;
                  const leftPos = isLastEdge ? Math.max(0, edgeX - 3) : edgeX;
                  const prevEdge = colIdx > 0 ? colEdges[colIdx - 1]! : 0;
                  const approxWidth = Math.max(1, Math.round(edgeX - prevEdge));
                  return (
                    <div
                      key={colIdx}
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={tr("调整第 {index} 列宽度", "Resize column {index}", { index: colIdx + 1 })}
                      aria-valuenow={approxWidth}
                      tabIndex={0}
                      className="agent-md-table-resizer"
                      data-col-index={colIdx}
                      data-active={activeDragCol === colIdx ? "true" : undefined}
                      style={{ left: `${leftPos}px` }}
                      title={tr("拖动调整列宽 · 双击恢复默认列宽", "Drag to resize column · Double-click to reset widths")}
                      onPointerDown={(e) => handleResizePointerDown(e, colIdx)}
                      onPointerMove={handleResizePointerMove}
                      onPointerUp={handleResizePointerUp}
                      onPointerCancel={handleResizePointerUp}
                      onLostPointerCapture={finishDrag}
                      onDoubleClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setModalColWidths(null);
                      }}
                      onKeyDown={(e) => handleResizeKeyDown(e, colIdx)}
                    />
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}

export interface AgentMarkdownTableProps {
  children?: ReactNode;
}

export const AgentMarkdownTable = memo(function AgentMarkdownTable({
  children,
}: AgentMarkdownTableProps) {
  const { tr } = useI18n();
  const [mode, setMode] = useState<MarkdownTableLayoutMode>(() => readMarkdownTableLayoutMode());
  const [colWidths, setColWidths] = useState<number[] | null>(null);
  const [colEdges, setColEdges] = useState<number[]>([]);
  const [tableMetrics, setTableMetrics] = useState<{ cols: number; rows: number; headHeight: number }>({
    cols: 0,
    rows: 0,
    headHeight: 34,
  });
  const [activeDragCol, setActiveDragCol] = useState<number | null>(null);
  const [scrollEdges, setScrollEdges] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });
  const [compactToolbar, setCompactToolbar] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [previewAppearance, setPreviewAppearance] = useState<string | undefined>(undefined);

  const shellRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const expandBtnRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef<DragSession | null>(null);
  const bleedOffsetRef = useRef(0);
  const colWidthsRef = useRef<number[] | null>(null);
  colWidthsRef.current = colWidths;
  const modeRef = useRef<MarkdownTableLayoutMode>(mode);
  modeRef.current = mode;

  const updateScrollEdges = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const maxScroll = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
    const nextLeft = scroller.scrollLeft > 2;
    const nextRight = maxScroll > 2 && scroller.scrollLeft < maxScroll - 2;
    setScrollEdges((prev) => (prev.left === nextLeft && prev.right === nextRight ? prev : { left: nextLeft, right: nextRight }));
  }, []);

  const clearInlineDragState = useCallback(() => {
    const active = dragRef.current;
    if (!active) return false;
    dragRef.current = null;
    active.cleanupWindowListeners();
    setActiveDragCol(null);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    return true;
  }, []);

  const syncTableGeometry = useCallback(() => {
    const shellEl = shellRef.current;
    const frameEl = frameRef.current;
    const scrollerEl = scrollerRef.current;
    const tableEl = tableRef.current;
    if (!shellEl || !frameEl || !scrollerEl || !tableEl) return;

    const currentMode = modeRef.current;
    const currentColWidths = colWidthsRef.current;

    const shellRect = shellEl.getBoundingClientRect();
    const nextCompact = shellRect.width > 0 && shellRect.width < 460;
    setCompactToolbar((prev) => (prev === nextCompact ? prev : nextCompact));

    // 1. Compute and apply bleed geometry before reading final column edges
    if (currentMode === "bleed" && shellRect.width > 0) {
      delete frameEl.dataset.fitClamped;
      const bounds = findBleedBounds(shellEl);
      const boundsRect = bounds.element.getBoundingClientRect();
      const usableWidth = Math.max(
        Math.round(shellRect.width),
        Math.floor(bounds.element.clientWidth - bounds.safeLeft - bounds.safeRight),
      );
      frameEl.style.setProperty("--md-table-bleed-max", `${usableWidth}px`);

      const explicitWidth = currentColWidths
        ? currentColWidths.reduce((acc, w) => acc + w, 0) + 2
        : null;
      let desiredWidth: number;
      if (explicitWidth !== null) {
        desiredWidth = explicitWidth;
      } else {
        frameEl.style.removeProperty("--md-table-bleed-width");
        desiredWidth = Math.max(frameEl.offsetWidth, tableEl.scrollWidth + 2);
      }

      const layout = computeBleedLayout({
        shellLeft: shellRect.left,
        shellWidth: shellRect.width,
        boundsLeft: boundsRect.left,
        boundsClientWidth: bounds.element.clientWidth,
        safeLeft: bounds.safeLeft,
        safeRight: bounds.safeRight,
        desiredWidth,
      });

      const activeDrag = dragRef.current;
      const appliedOffset = activeDrag
        ? clampBleedOffsetForDrag({
            startMarginLeft: activeDrag.startBleedOffset,
            shellLeft: shellRect.left,
            frameWidth: layout.frameWidth,
            boundsLeft: boundsRect.left,
            boundsClientWidth: bounds.element.clientWidth,
            safeLeft: bounds.safeLeft,
            safeRight: bounds.safeRight,
          })
        : layout.marginLeft;

      bleedOffsetRef.current = appliedOffset;
      frameEl.style.setProperty("--md-table-bleed-max", `${layout.maxBleedWidth}px`);
      frameEl.style.setProperty("--md-table-bleed-width", `${layout.frameWidth}px`);
      frameEl.style.setProperty("--md-table-bleed-offset", `${appliedOffset}px`);
      frameEl.dataset.bleeding = layout.isBleeding ? "true" : "false";
    } else {
      bleedOffsetRef.current = 0;
      frameEl.style.removeProperty("--md-table-bleed-max");
      frameEl.style.removeProperty("--md-table-bleed-width");
      frameEl.style.removeProperty("--md-table-bleed-offset");
      delete frameEl.dataset.bleeding;

      if (currentMode === "fit" && !currentColWidths) {
        delete frameEl.dataset.fitClamped;
        if (scrollerEl.clientWidth > 0 && tableEl.scrollWidth > scrollerEl.clientWidth + 1) {
          frameEl.dataset.fitClamped = "true";
        }
      } else {
        delete frameEl.dataset.fitClamped;
      }
    }

    // 2. Measure header cells & row count for resize handles and subtle ticks
    const headerCells = getHeaderCells(tableEl);
    const bodyRows = getBodyRowCount(tableEl);
    const tableRect = tableEl.getBoundingClientRect();
    const headHeight = Math.round(tableEl.tHead?.getBoundingClientRect().height || headerCells[0]?.getBoundingClientRect().height || 34);

    if (currentColWidths && headerCells.length > 0 && currentColWidths.length !== headerCells.length) {
      clearInlineDragState();
      setColWidths(null);
    }

    const nextEdges = headerCells.map((cell) => {
      const rect = cell.getBoundingClientRect();
      return Math.round((rect.right - tableRect.left) * 2) / 2;
    });

    setColEdges((prev) => {
      if (prev.length === nextEdges.length && prev.every((v, idx) => Math.abs(v - nextEdges[idx]!) < 0.5)) {
        return prev;
      }
      return nextEdges;
    });

    setTableMetrics((prev) => (
      prev.cols === headerCells.length && prev.rows === bodyRows && prev.headHeight === headHeight
        ? prev
        : { cols: headerCells.length, rows: bodyRows, headHeight }
    ));

    updateScrollEdges();
  }, [clearInlineDragState, updateScrollEdges]);

  const finishDrag = useCallback(() => {
    if (!clearInlineDragState()) return;
    window.requestAnimationFrame(() => {
      syncTableGeometry();
    });
  }, [clearInlineDragState, syncTableGeometry]);

  useIsomorphicLayoutEffect(() => {
    syncTableGeometry();
  }, [children, mode, colWidths, syncTableGeometry]);

  useEffect(() => {
    const shellEl = shellRef.current;
    const tableEl = tableRef.current;
    if (!shellEl || !tableEl) return;

    const bounds = findBleedBounds(shellEl);
    let rafId = 0;
    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        syncTableGeometry();
      });
    };

    const resizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(scheduleSync)
      : null;

    resizeObserver?.observe(shellEl);
    resizeObserver?.observe(tableEl);
    if (bounds.element !== shellEl) {
      resizeObserver?.observe(bounds.element);
    }
    window.addEventListener("resize", scheduleSync);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      window.removeEventListener("resize", scheduleSync);
    };
  }, [mode, syncTableGeometry]);

  // Ensure body drag cursor/user-select and window listeners are always cleaned up on unmount
  useEffect(() => () => {
    clearInlineDragState();
  }, [clearInlineDragState]);

  const handleModeChange = useCallback((nextMode: MarkdownTableLayoutMode) => {
    setMode(nextMode);
    writeMarkdownTableLayoutMode(nextMode);
  }, []);

  const handleResetColumnWidths = useCallback(() => {
    setColWidths(null);
  }, []);

  const handleOpenExpanded = useCallback(() => {
    const scopedAppearance = shellRef.current
      ?.closest<HTMLElement>("[data-preview-appearance]")
      ?.dataset.previewAppearance;
    setPreviewAppearance(scopedAppearance);
    setExpanded(true);
  }, []);

  const handleCloseExpanded = useCallback(() => {
    setExpanded(false);
    window.requestAnimationFrame(() => {
      expandBtnRef.current?.focus();
    });
  }, []);

  const handleResizePointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>, columnIndex: number) => {
    if (e.button !== 0) return;
    const tableEl = tableRef.current;
    const scrollerEl = scrollerRef.current;
    if (!tableEl || !scrollerEl) return;

    const headerCells = getHeaderCells(tableEl);
    if (headerCells.length === 0 || columnIndex >= headerCells.length) return;
    if (modeRef.current === "fit" && columnIndex >= headerCells.length - 1) return;

    e.preventDefault();
    e.stopPropagation();

    const startWidths = headerCells.map((cell) => Math.max(28, Math.round(cell.getBoundingClientRect().width)));
    // In bleed mode, allow shrinking back down to the un-bled conversation column width
    const containerWidth = modeRef.current === "bleed"
      ? Math.max(0, Math.round((shellRef.current?.clientWidth ?? scrollerEl.clientWidth) - 2))
      : Math.round(scrollerEl.clientWidth);
    const cleanupWindowListeners = attachWindowDragGuard(finishDrag);

    dragRef.current = {
      pointerId: e.pointerId,
      columnIndex,
      startX: e.clientX,
      startWidths,
      containerWidth,
      startBleedOffset: bleedOffsetRef.current,
      mode: modeRef.current,
      cleanupWindowListeners,
    };

    setActiveDragCol(columnIndex);
    setColWidths(startWidths);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Window fallback guard handles release if pointer capture is unavailable
    }
  }, [finishDrag]);

  const handleResizePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.preventDefault();
    const deltaX = e.clientX - drag.startX;
    const nextWidths = computeResizedColumnWidths({
      mode: drag.mode,
      startWidths: drag.startWidths,
      columnIndex: drag.columnIndex,
      deltaX,
      containerWidth: drag.containerWidth,
    });
    setColWidths(nextWidths);
  }, []);

  const handleResizePointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release errors
    }
    finishDrag();
  }, [finishDrag]);

  const handleResizeKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>, columnIndex: number) => {
    if (e.key === "Enter" || e.key === "0") {
      e.preventDefault();
      e.stopPropagation();
      handleResetColumnWidths();
      return;
    }
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const tableEl = tableRef.current;
    const scrollerEl = scrollerRef.current;
    if (!tableEl || !scrollerEl) return;

    const headerCells = getHeaderCells(tableEl);
    if (headerCells.length === 0 || columnIndex >= headerCells.length) return;
    if (modeRef.current === "fit" && columnIndex >= headerCells.length - 1) return;

    e.preventDefault();
    e.stopPropagation();
    const step = (e.shiftKey ? 40 : 16) * (e.key === "ArrowLeft" ? -1 : 1);
    const startWidths = headerCells.map((cell) => Math.max(28, Math.round(cell.getBoundingClientRect().width)));
    const containerWidth = modeRef.current === "bleed"
      ? Math.max(0, Math.round((shellRef.current?.clientWidth ?? scrollerEl.clientWidth) - 2))
      : Math.round(scrollerEl.clientWidth);
    const nextWidths = computeResizedColumnWidths({
      mode: modeRef.current,
      startWidths,
      columnIndex,
      deltaX: step,
      containerWidth,
    });
    setColWidths(nextWidths);
  }, [handleResetColumnWidths]);

  const colgroupWidths = useMemo(() => {
    if (!colWidths || colWidths.length === 0) return null;
    if (mode === "fit") {
      return computeFitColumnPercentages(colWidths).map((pct) => `${pct.toFixed(4)}%`);
    }
    return colWidths.map((px) => `${px}px`);
  }, [colWidths, mode]);

  const tableInlineStyle = useMemo<CSSProperties | undefined>(() => {
    if (!colWidths || colWidths.length === 0) return undefined;
    if (mode === "fit") {
      return { width: "100%", tableLayout: "fixed" };
    }
    const totalPx = colWidths.reduce((acc, w) => acc + w, 0);
    return { width: `${totalPx}px`, minWidth: "100%", tableLayout: "fixed" };
  }, [colWidths, mode]);

  const resizableEdgeCount = mode === "fit"
    ? Math.max(0, colEdges.length - 1)
    : colEdges.length;

  const isResizing = activeDragCol !== null;
  const hasCustomWidths = colWidths !== null;

  const modeOptions: ReadonlyArray<{
    id: MarkdownTableLayoutMode;
    label: string;
    title: string;
    icon: ReactNode;
  }> = [
    {
      id: "scroll",
      label: tr("横向滚动", "Scroll"),
      title: tr("保持对话流列宽，超宽时横向滚动", "Keep column width and scroll horizontally when wide"),
      icon: <ScrollModeIcon />,
    },
    {
      id: "fit",
      label: tr("最大宽度", "Fit width"),
      title: tr("保持在对话流最大宽度内自动折行，不横向滚动", "Fit strictly within conversation max width without horizontal scrolling"),
      icon: <FitModeIcon />,
    },
    {
      id: "bleed",
      label: tr("两侧溢出", "Overflow"),
      title: tr("允许表格向对话流左右两侧留白溢出展开", "Allow table to expand symmetrically into left and right stream margins"),
      icon: <BleedModeIcon />,
    },
  ];

  const metaSummary = tableMetrics.cols > 0
    ? (tableMetrics.rows > 0
        ? tr("{cols} 列 · {rows} 行", "{cols} cols · {rows} rows", { cols: tableMetrics.cols, rows: tableMetrics.rows })
        : tr("{cols} 列", "{cols} cols", { cols: tableMetrics.cols }))
    : "";

  return (
    <div
      ref={shellRef}
      className="agent-markdown-table"
      data-layout-mode={mode}
      data-resized={hasCustomWidths ? "true" : undefined}
      data-resizing={isResizing ? "true" : undefined}
      data-compact={compactToolbar ? "true" : undefined}
      role="region"
      aria-label={tr("表格", "Table")}
    >
      <div
        ref={frameRef}
        className="agent-md-table-frame"
        data-can-scroll-left={scrollEdges.left ? "true" : undefined}
        data-can-scroll-right={scrollEdges.right ? "true" : undefined}
        style={{ "--md-table-head-height": `${tableMetrics.headHeight}px` } as CSSProperties}
      >
        <div
          className="agent-md-table-toolbar"
          role="toolbar"
          aria-label={tr("表格显示模式与列宽操作", "Table layout mode and column controls")}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="agent-md-table-toolbar-left">
            {metaSummary && !compactToolbar && (
              <span className="agent-md-table-meta">{metaSummary}</span>
            )}
            {hasCustomWidths && (
              <button
                type="button"
                className="agent-md-table-reset-btn"
                title={tr("恢复默认列宽", "Reset column widths")}
                onClick={handleResetColumnWidths}
              >
                <ResetWidthIcon />
                <span>{tr("重置列宽", "Reset")}</span>
              </button>
            )}
          </div>

          <div className="agent-md-table-toolbar-right">
            <div
              className="agent-md-table-mode-group"
              role="radiogroup"
              aria-label={tr("表格宽度模式", "Table width mode")}
            >
              {modeOptions.map((item) => {
                const active = mode === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-mode-option={item.id}
                    data-active={active ? "true" : undefined}
                    className="agent-md-table-mode-btn"
                    title={item.title}
                    onClick={() => handleModeChange(item.id)}
                  >
                    {item.icon}
                    <span className="agent-md-table-mode-label">{item.label}</span>
                  </button>
                );
              })}
            </div>

            <button
              ref={expandBtnRef}
              type="button"
              className="agent-md-table-expand-btn"
              data-table-expand="true"
              aria-label={tr("放大查看表格", "Expand table")}
              title={tr("放大查看表格", "Expand table")}
              onClick={handleOpenExpanded}
            >
              <ExpandTableIcon />
            </button>
          </div>
        </div>

        <div className="agent-md-table-scroller-wrap">
          <div
            ref={scrollerRef}
            className="agent-md-table-scroller"
            tabIndex={0}
            onScroll={updateScrollEdges}
          >
            <div className="agent-md-table-canvas">
              <table ref={tableRef} style={tableInlineStyle}>
                {colgroupWidths && (
                  <colgroup>
                    {colgroupWidths.map((width, idx) => (
                      <col key={idx} style={{ width }} />
                    ))}
                  </colgroup>
                )}
                {children}
              </table>

              {resizableEdgeCount > 0 && (
                <div className="agent-md-table-resizers">
                  {colEdges.slice(0, resizableEdgeCount).map((edgeX, colIdx) => {
                    const isLastEdge = colIdx === colEdges.length - 1;
                    const leftPos = isLastEdge ? Math.max(0, edgeX - 3) : edgeX;
                    const prevEdge = colIdx > 0 ? colEdges[colIdx - 1]! : 0;
                    const approxWidth = Math.max(1, Math.round(edgeX - prevEdge));
                    return (
                      <div
                        key={colIdx}
                        role="separator"
                        aria-orientation="vertical"
                        aria-label={tr("调整第 {index} 列宽度", "Resize column {index}", { index: colIdx + 1 })}
                        aria-valuenow={approxWidth}
                        tabIndex={0}
                        className="agent-md-table-resizer"
                        data-col-index={colIdx}
                        data-active={activeDragCol === colIdx ? "true" : undefined}
                        style={{ left: `${leftPos}px` }}
                        title={tr("拖动调整列宽 · 双击恢复默认列宽", "Drag to resize column · Double-click to reset widths")}
                        onPointerDown={(e) => handleResizePointerDown(e, colIdx)}
                        onPointerMove={handleResizePointerMove}
                        onPointerUp={handleResizePointerUp}
                        onPointerCancel={handleResizePointerUp}
                        onLostPointerCapture={finishDrag}
                        onDoubleClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          handleResetColumnWidths();
                        }}
                        onKeyDown={(e) => handleResizeKeyDown(e, colIdx)}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {expanded && (
        <ExpandedTableModal
          initialColWidths={colWidths}
          initialMode={mode === "fit" ? "fit" : "scroll"}
          metaSummary={metaSummary}
          previewAppearance={previewAppearance}
          onClose={handleCloseExpanded}
        >
          {children}
        </ExpandedTableModal>
      )}
    </div>
  );
});
