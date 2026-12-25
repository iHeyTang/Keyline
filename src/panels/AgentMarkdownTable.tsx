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
  computeResizedColumnWidths,
  DEFAULT_MARKDOWN_TABLE_ZOOM,
  MAX_MARKDOWN_TABLE_COL_WIDTH,
  MAX_MARKDOWN_TABLE_ZOOM,
  MIN_MARKDOWN_TABLE_COL_WIDTH,
  MIN_MARKDOWN_TABLE_ZOOM,
  stepMarkdownTableZoom,
} from "./markdown-table-layout";
import "./agent-markdown-table.css";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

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

function getLayoutScaleX(tableEl: HTMLTableElement, tableRect: DOMRect): number {
  if (tableEl.offsetWidth <= 0) return 1;
  const ratio = tableRect.width / tableEl.offsetWidth;
  return Number.isFinite(ratio) && ratio > 0.1 ? ratio : 1;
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
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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
  moved: boolean;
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
  metaSummary: string;
  previewAppearance?: string;
  onClose: () => void;
}

function ExpandedTableModal({
  children,
  initialColWidths,
  metaSummary,
  previewAppearance,
  onClose,
}: ExpandedTableModalProps) {
  const { tr } = useI18n();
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
  const backdropDownRef = useRef(false);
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
    const tableEl = tableRef.current;
    if (!tableEl) return;

    const headerCells = getHeaderCells(tableEl);
    if (colWidthsRef.current && headerCells.length > 0 && colWidthsRef.current.length !== headerCells.length) {
      finishDrag();
      setModalColWidths(null);
    }

    const tableRect = tableEl.getBoundingClientRect();
    const scaleX = getLayoutScaleX(tableEl, tableRect);
    const nextHeadHeight = Math.round(
      tableEl.tHead?.offsetHeight
      || headerCells[0]?.offsetHeight
      || 34,
    );
    setHeadHeight((prev) => (prev === nextHeadHeight ? prev : nextHeadHeight));

    const nextEdges = headerCells.map((cell) => {
      const rect = cell.getBoundingClientRect();
      return Math.round(((rect.right - tableRect.left) / scaleX) * 2) / 2;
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
    return () => {
      if (dialog.open && typeof dialog.close === "function") {
        dialog.close();
      }
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    syncModalGeometry();
  }, [children, zoom, modalColWidths, syncModalGeometry]);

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

    e.preventDefault();
    e.stopPropagation();

    if (dragRef.current) finishDrag();

    const tableRect = tableEl.getBoundingClientRect();
    const layoutScaleX = getLayoutScaleX(tableEl, tableRect);
    const scale = zoomRef.current;
    const startWidths = headerCells.map((cell) => (
      Math.max(28, Math.round(cell.getBoundingClientRect().width / (layoutScaleX * scale)))
    ));
    const cleanupWindowListeners = attachWindowDragGuard(finishDrag);
    dragRef.current = {
      pointerId: e.pointerId,
      columnIndex,
      startX: e.clientX,
      startWidths,
      containerWidth: Math.round(scrollerEl.clientWidth / scale),
      moved: false,
      cleanupWindowListeners,
    };

    setActiveDragCol(columnIndex);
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
    const rawDelta = e.clientX - drag.startX;
    if (!drag.moved) {
      if (Math.abs(rawDelta) < 1) return;
      drag.moved = true;
    }
    const scale = zoomRef.current;
    const nextWidths = computeResizedColumnWidths({
      startWidths: drag.startWidths,
      columnIndex: drag.columnIndex,
      deltaX: rawDelta / scale,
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

    e.preventDefault();
    e.stopPropagation();
    const tableRect = tableEl.getBoundingClientRect();
    const layoutScaleX = getLayoutScaleX(tableEl, tableRect);
    const scale = zoomRef.current;
    const step = ((e.shiftKey ? 40 : 16) * (e.key === "ArrowLeft" ? -1 : 1)) / scale;
    const startWidths = headerCells.map((cell) => (
      Math.max(28, Math.round(cell.getBoundingClientRect().width / (layoutScaleX * scale)))
    ));
    const nextWidths = computeResizedColumnWidths({
      startWidths,
      columnIndex,
      deltaX: step,
      containerWidth: Math.round(scrollerEl.clientWidth / scale),
    });
    setModalColWidths(nextWidths);
  }, []);

  const colgroupWidths = useMemo(() => {
    if (!modalColWidths || modalColWidths.length === 0) return null;
    return modalColWidths.map((px) => `${Math.round(px * zoom)}px`);
  }, [modalColWidths, zoom]);

  const tableInlineStyle = useMemo<CSSProperties | undefined>(() => {
    if (!modalColWidths || modalColWidths.length === 0) return undefined;
    const totalPx = modalColWidths.reduce((acc, w) => acc + Math.round(w * zoom), 0);
    return { width: `${totalPx}px`, minWidth: "100%", tableLayout: "fixed" };
  }, [modalColWidths, zoom]);

  const zoomPercent = Math.round(zoom * 100);
  const canZoomOut = zoom > MIN_MARKDOWN_TABLE_ZOOM + 0.001;
  const canZoomIn = zoom < MAX_MARKDOWN_TABLE_ZOOM - 0.001;

  if (typeof document === "undefined") return null;

  return createPortal(
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      className="agent-md-table-modal-dialog"
      data-preview-appearance={previewAppearance}
      aria-label={tr("放大查看表格", "Expanded table view")}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.repeat && !e.nativeEvent.isComposing && e.keyCode !== 229) {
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
      onPointerDown={(e) => {
        backdropDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        e.stopPropagation();
        const shouldClose = backdropDownRef.current && e.target === e.currentTarget;
        backdropDownRef.current = false;
        if (shouldClose) onClose();
      }}
    >
      <div
        className="agent-md-table-modal"
        onAnimationEnd={syncModalGeometry}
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

            {colEdges.length > 0 && (
              <div className="agent-md-table-resizers">
                {colEdges.map((edgeX, colIdx) => {
                  const isLastEdge = colIdx === colEdges.length - 1;
                  const leftPos = isLastEdge ? Math.max(0, edgeX - 4.5) : edgeX;
                  const prevEdge = colIdx > 0 ? colEdges[colIdx - 1]! : 0;
                  const approxWidth = Math.max(1, Math.round(edgeX - prevEdge));
                  return (
                    <div
                      key={colIdx}
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={tr("调整第 {index} 列宽度", "Resize column {index}", { index: colIdx + 1 })}
                      aria-valuemin={MIN_MARKDOWN_TABLE_COL_WIDTH}
                      aria-valuemax={MAX_MARKDOWN_TABLE_COL_WIDTH}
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
  const [colWidths, setColWidths] = useState<number[] | null>(null);
  const [colEdges, setColEdges] = useState<number[]>([]);
  const [tableMetrics, setTableMetrics] = useState<{ cols: number; rows: number; headHeight: number }>({
    cols: 0,
    rows: 0,
    headHeight: 34,
  });
  const [activeDragCol, setActiveDragCol] = useState<number | null>(null);
  const [scrollEdges, setScrollEdges] = useState<{ left: boolean; right: boolean; scrollable: boolean }>({
    left: false,
    right: false,
    scrollable: false,
  });
  const [expanded, setExpanded] = useState(false);
  const [previewAppearance, setPreviewAppearance] = useState<string | undefined>(undefined);

  const shellRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const expandBtnRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef<DragSession | null>(null);
  const colWidthsRef = useRef<number[] | null>(null);
  colWidthsRef.current = colWidths;

  const updateScrollEdges = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const maxScroll = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
    const nextScrollable = maxScroll > 2;
    const nextLeft = scroller.scrollLeft > 2;
    const nextRight = nextScrollable && scroller.scrollLeft < maxScroll - 2;
    setScrollEdges((prev) => (
      prev.left === nextLeft && prev.right === nextRight && prev.scrollable === nextScrollable
        ? prev
        : { left: nextLeft, right: nextRight, scrollable: nextScrollable }
    ));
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
    const tableEl = tableRef.current;
    if (!tableEl) return;

    const currentColWidths = colWidthsRef.current;
    const headerCells = getHeaderCells(tableEl);
    const bodyRows = getBodyRowCount(tableEl);
    const tableRect = tableEl.getBoundingClientRect();
    const scaleX = getLayoutScaleX(tableEl, tableRect);
    const headHeight = Math.round(
      tableEl.tHead?.offsetHeight
      || headerCells[0]?.offsetHeight
      || 34,
    );

    if (currentColWidths && headerCells.length > 0 && currentColWidths.length !== headerCells.length) {
      clearInlineDragState();
      setColWidths(null);
    }

    const nextEdges = headerCells.map((cell) => {
      const rect = cell.getBoundingClientRect();
      return Math.round(((rect.right - tableRect.left) / scaleX) * 2) / 2;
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
  }, [children, colWidths, syncTableGeometry]);

  useEffect(() => {
    const shellEl = shellRef.current;
    const tableEl = tableRef.current;
    if (!shellEl || !tableEl) return;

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
    window.addEventListener("resize", scheduleSync);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      window.removeEventListener("resize", scheduleSync);
    };
  }, [syncTableGeometry]);

  useEffect(() => () => {
    clearInlineDragState();
  }, [clearInlineDragState]);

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

    e.preventDefault();
    e.stopPropagation();

    if (dragRef.current) clearInlineDragState();

    const tableRect = tableEl.getBoundingClientRect();
    const layoutScaleX = getLayoutScaleX(tableEl, tableRect);
    const startWidths = headerCells.map((cell) => (
      Math.max(28, Math.round(cell.getBoundingClientRect().width / layoutScaleX))
    ));
    const cleanupWindowListeners = attachWindowDragGuard(finishDrag);

    dragRef.current = {
      pointerId: e.pointerId,
      columnIndex,
      startX: e.clientX,
      startWidths,
      containerWidth: Math.round(scrollerEl.clientWidth),
      moved: false,
      cleanupWindowListeners,
    };

    setActiveDragCol(columnIndex);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Window fallback guard handles release if pointer capture is unavailable
    }
  }, [clearInlineDragState, finishDrag]);

  const handleResizePointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.preventDefault();
    const rawDelta = e.clientX - drag.startX;
    if (!drag.moved) {
      if (Math.abs(rawDelta) < 1) return;
      drag.moved = true;
    }
    const nextWidths = computeResizedColumnWidths({
      startWidths: drag.startWidths,
      columnIndex: drag.columnIndex,
      deltaX: rawDelta,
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

    e.preventDefault();
    e.stopPropagation();
    const tableRect = tableEl.getBoundingClientRect();
    const layoutScaleX = getLayoutScaleX(tableEl, tableRect);
    const step = (e.shiftKey ? 40 : 16) * (e.key === "ArrowLeft" ? -1 : 1);
    const startWidths = headerCells.map((cell) => (
      Math.max(28, Math.round(cell.getBoundingClientRect().width / layoutScaleX))
    ));
    const nextWidths = computeResizedColumnWidths({
      startWidths,
      columnIndex,
      deltaX: step,
      containerWidth: Math.round(scrollerEl.clientWidth),
    });
    setColWidths(nextWidths);
  }, [handleResetColumnWidths]);

  const colgroupWidths = useMemo(() => {
    if (!colWidths || colWidths.length === 0) return null;
    return colWidths.map((px) => `${px}px`);
  }, [colWidths]);

  const tableInlineStyle = useMemo<CSSProperties | undefined>(() => {
    if (!colWidths || colWidths.length === 0) return undefined;
    const totalPx = colWidths.reduce((acc, w) => acc + w, 0);
    return { width: `${totalPx}px`, minWidth: "100%", tableLayout: "fixed" };
  }, [colWidths]);

  const isResizing = activeDragCol !== null;
  const hasCustomWidths = colWidths !== null;

  const metaSummary = tableMetrics.cols > 0
    ? (tableMetrics.rows > 0
        ? tr("{cols} 列 · {rows} 行", "{cols} cols · {rows} rows", { cols: tableMetrics.cols, rows: tableMetrics.rows })
        : tr("{cols} 列", "{cols} cols", { cols: tableMetrics.cols }))
    : "";

  return (
    <div
      ref={shellRef}
      className="agent-markdown-table"
      data-resized={hasCustomWidths ? "true" : undefined}
      data-resizing={isResizing ? "true" : undefined}
      role="region"
      aria-label={tr("表格", "Table")}
    >
      <div
        className="agent-md-table-frame"
        data-can-scroll-left={scrollEdges.left ? "true" : undefined}
        data-can-scroll-right={scrollEdges.right ? "true" : undefined}
        style={{ "--md-table-head-height": `${tableMetrics.headHeight}px` } as CSSProperties}
      >
        <div
          className="agent-md-table-toolbar"
          role="toolbar"
          aria-label={tr("表格操作", "Table controls")}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="agent-md-table-toolbar-left">
            {metaSummary && (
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
              <span>{tr("放大", "Expand")}</span>
            </button>
          </div>
        </div>

        <div className="agent-md-table-scroller-wrap">
          <div
            ref={scrollerRef}
            className="agent-md-table-scroller"
            tabIndex={scrollEdges.scrollable ? 0 : undefined}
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

              {colEdges.length > 0 && (
                <div className="agent-md-table-resizers">
                  {colEdges.map((edgeX, colIdx) => {
                    const isLastEdge = colIdx === colEdges.length - 1;
                    const leftPos = isLastEdge ? Math.max(0, edgeX - 4.5) : edgeX;
                    const prevEdge = colIdx > 0 ? colEdges[colIdx - 1]! : 0;
                    const approxWidth = Math.max(1, Math.round(edgeX - prevEdge));
                    return (
                      <div
                        key={colIdx}
                        role="separator"
                        aria-orientation="vertical"
                        aria-label={tr("调整第 {index} 列宽度", "Resize column {index}", { index: colIdx + 1 })}
                        aria-valuemin={MIN_MARKDOWN_TABLE_COL_WIDTH}
                        aria-valuemax={MAX_MARKDOWN_TABLE_COL_WIDTH}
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
