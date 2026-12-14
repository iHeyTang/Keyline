import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  clampDragOffsetY,
  computePartnerDropIndex,
  computePartnerShiftY,
  moveItemInArray,
  type PartnerItemMetric,
} from "./partner-reorder";

const DRAG_ACTIVATION_PX = 5;
const AUTO_SCROLL_EDGE_PX = 36;
const AUTO_SCROLL_MAX_STEP_PX = 10;

interface DragRenderState {
  agentId: string;
  dragIndex: number;
  targetIndex: number;
  offsetY: number;
  dragSlotSize: number;
}

interface ActiveDragSession {
  agentId: string;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  lastClientY: number;
  activated: boolean;
  orderedIds: string[];
  orderedIdsKey: string;
  dragIndex: number;
  targetIndex: number;
  metrics: PartnerItemMetric[];
  gap: number;
  dragSlotSize: number;
  scrollEl: HTMLElement | null;
  startScrollTop: number;
}

function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let curr = el?.parentElement ?? null;
  while (curr) {
    const style = window.getComputedStyle(curr);
    if (
      (style.overflowY === "auto" || style.overflowY === "scroll" || style.overflowY === "overlay")
      && curr.scrollHeight > curr.clientHeight + 1
    ) {
      return curr;
    }
    curr = curr.parentElement;
  }
  return null;
}

export function usePartnerListDragReorder({
  orderedIds,
  enabled,
  onReorder,
}: {
  orderedIds: readonly string[];
  enabled: boolean;
  onReorder: (nextIds: string[]) => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const itemNodesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const sessionRef = useRef<ActiveDragSession | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const cleanupListenersRef = useRef<(() => void) | null>(null);
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;

  const orderedIdsKey = orderedIds.join("\0");
  const orderedIdsRef = useRef<readonly string[]>(orderedIds);
  orderedIdsRef.current = orderedIds;

  const [dragState, setDragState] = useState<DragRenderState | null>(null);

  const stopAutoScroll = useCallback(() => {
    if (autoScrollRafRef.current !== null) {
      window.cancelAnimationFrame(autoScrollRafRef.current);
      autoScrollRafRef.current = null;
    }
  }, []);

  const restoreBodyStyles = useCallback(() => {
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }, []);

  const armSuppressNextClick = useCallback(() => {
    suppressClickRef.current = true;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
    }
    suppressClickTimerRef.current = window.setTimeout(() => {
      suppressClickTimerRef.current = null;
      suppressClickRef.current = false;
    }, 0);
  }, []);

  const teardownSession = useCallback((wasActivated: boolean) => {
    stopAutoScroll();
    cleanupListenersRef.current?.();
    cleanupListenersRef.current = null;
    sessionRef.current = null;
    if (wasActivated) {
      restoreBodyStyles();
      armSuppressNextClick();
      setDragState(null);
    }
  }, [armSuppressNextClick, restoreBodyStyles, stopAutoScroll]);

  const updateDragFromPointer = useCallback((session: ActiveDragSession) => {
    const scrollDelta = session.scrollEl ? (session.scrollEl.scrollTop - session.startScrollTop) : 0;
    const rawDeltaY = (session.lastClientY - session.startClientY) + scrollDelta;
    const offsetY = clampDragOffsetY(session.metrics, session.dragIndex, rawDeltaY, session.gap, 4);
    const targetIndex = computePartnerDropIndex(session.metrics, session.dragIndex, offsetY, session.gap);
    session.targetIndex = targetIndex;
    setDragState({
      agentId: session.agentId,
      dragIndex: session.dragIndex,
      targetIndex,
      offsetY,
      dragSlotSize: session.dragSlotSize,
    });
  }, []);

  const tickAutoScroll = useCallback(() => {
    autoScrollRafRef.current = null;
    const session = sessionRef.current;
    if (!session || !session.activated || !session.scrollEl) return;
    const scrollEl = session.scrollEl;
    const rect = scrollEl.getBoundingClientRect();
    let step = 0;
    if (session.lastClientY < rect.top + AUTO_SCROLL_EDGE_PX && scrollEl.scrollTop > 0) {
      const ratio = Math.min(1, (rect.top + AUTO_SCROLL_EDGE_PX - session.lastClientY) / AUTO_SCROLL_EDGE_PX);
      step = -Math.max(2, Math.round(ratio * AUTO_SCROLL_MAX_STEP_PX));
    } else if (
      session.lastClientY > rect.bottom - AUTO_SCROLL_EDGE_PX
      && scrollEl.scrollTop + scrollEl.clientHeight < scrollEl.scrollHeight
    ) {
      const ratio = Math.min(1, (session.lastClientY - (rect.bottom - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX);
      step = Math.max(2, Math.round(ratio * AUTO_SCROLL_MAX_STEP_PX));
    }
    if (step === 0) return;
    const prevTop = scrollEl.scrollTop;
    scrollEl.scrollTop = prevTop + step;
    if (scrollEl.scrollTop !== prevTop) {
      updateDragFromPointer(session);
      autoScrollRafRef.current = window.requestAnimationFrame(tickAutoScroll);
    }
  }, [updateDragFromPointer]);

  const ensureAutoScrollLoop = useCallback((session: ActiveDragSession) => {
    if (!session.scrollEl || autoScrollRafRef.current !== null) return;
    const rect = session.scrollEl.getBoundingClientRect();
    const nearTop = session.lastClientY < rect.top + AUTO_SCROLL_EDGE_PX && session.scrollEl.scrollTop > 0;
    const nearBottom = session.lastClientY > rect.bottom - AUTO_SCROLL_EDGE_PX
      && session.scrollEl.scrollTop + session.scrollEl.clientHeight < session.scrollEl.scrollHeight;
    if (nearTop || nearBottom) {
      autoScrollRafRef.current = window.requestAnimationFrame(tickAutoScroll);
    }
  }, [tickAutoScroll]);

  const cancelActiveDrag = useCallback(() => {
    const session = sessionRef.current;
    if (!session) return;
    teardownSession(session.activated);
  }, [teardownSession]);

  // Cancel any active drag if the list becomes non-reorderable or changes externally mid-drag.
  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    if (!enabled || session.orderedIdsKey !== orderedIdsKey) {
      cancelActiveDrag();
    }
  }, [enabled, orderedIdsKey, cancelActiveDrag]);

  // Clean up on unmount.
  useEffect(() => () => {
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    const session = sessionRef.current;
    if (session) {
      stopAutoScroll();
      cleanupListenersRef.current?.();
      cleanupListenersRef.current = null;
      sessionRef.current = null;
      if (session.activated) restoreBodyStyles();
    }
  }, [restoreBodyStyles, stopAutoScroll]);

  const setItemRef = useCallback((agentId: string, node: HTMLDivElement | null) => {
    if (node) itemNodesRef.current.set(agentId, node);
    else itemNodesRef.current.delete(agentId);
  }, []);

  const handleRowPointerDown = useCallback((agentId: string, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!enabled) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (sessionRef.current) return;

    const currentIds = orderedIdsRef.current.slice();
    const dragIndex = currentIds.indexOf(agentId);
    if (dragIndex < 0 || currentIds.length < 2) return;

    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    suppressClickRef.current = false;

    const session: ActiveDragSession = {
      agentId,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      lastClientY: event.clientY,
      activated: false,
      orderedIds: currentIds,
      orderedIdsKey: currentIds.join("\0"),
      dragIndex,
      targetIndex: dragIndex,
      metrics: [],
      gap: 1,
      dragSlotSize: 0,
      scrollEl: null,
      startScrollTop: 0,
    };
    sessionRef.current = session;

    const activateSession = () => {
      const listEl = listRef.current;
      if (!listEl) return false;
      const listRect = listEl.getBoundingClientRect();
      const metrics: PartnerItemMetric[] = [];
      for (const id of session.orderedIds) {
        const node = itemNodesRef.current.get(id);
        if (!node) return false;
        const rect = node.getBoundingClientRect();
        const top = rect.top - listRect.top;
        metrics.push({
          id,
          top,
          height: rect.height,
          bottom: top + rect.height,
        });
      }
      if (metrics.length < 2) return false;
      const measuredGap = Math.max(0, metrics[1]!.top - metrics[0]!.bottom);
      session.metrics = metrics;
      session.gap = measuredGap;
      session.dragSlotSize = metrics[session.dragIndex]!.height + measuredGap;
      session.scrollEl = findScrollContainer(listEl);
      session.startScrollTop = session.scrollEl?.scrollTop ?? 0;
      session.activated = true;
      document.body.style.cursor = "grabbing";
      document.body.style.userSelect = "none";
      return true;
    };

    let moveRafId = 0;

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const active = sessionRef.current;
      if (!active || moveEvent.pointerId !== active.pointerId) return;
      active.lastClientY = moveEvent.clientY;
      if (!active.activated) {
        const dist = Math.hypot(moveEvent.clientX - active.startClientX, moveEvent.clientY - active.startClientY);
        if (dist < DRAG_ACTIVATION_PX) return;
        if (!activateSession()) {
          teardownSession(false);
          return;
        }
      }
      moveEvent.preventDefault();
      if (moveRafId === 0) {
        moveRafId = requestAnimationFrame(() => {
          moveRafId = 0;
          const live = sessionRef.current;
          if (!live || !live.activated) return;
          updateDragFromPointer(live);
          ensureAutoScrollLoop(live);
        });
      }
    };

    const handlePointerUp = (upEvent: PointerEvent) => {
      const active = sessionRef.current;
      if (!active || upEvent.pointerId !== active.pointerId) return;
      if (moveRafId !== 0) {
        cancelAnimationFrame(moveRafId);
        moveRafId = 0;
        if (active.activated) updateDragFromPointer(active);
      }
      const wasActivated = active.activated;
      const fromIndex = active.dragIndex;
      const toIndex = active.targetIndex;
      const snapshotIds = active.orderedIds;
      teardownSession(wasActivated);
      if (wasActivated && toIndex !== fromIndex) {
        onReorderRef.current(moveItemInArray(snapshotIds, fromIndex, toIndex));
      }
    };

    const handlePointerCancel = (cancelEvent: PointerEvent) => {
      const active = sessionRef.current;
      if (!active || cancelEvent.pointerId !== active.pointerId) return;
      if (moveRafId !== 0) {
        cancelAnimationFrame(moveRafId);
        moveRafId = 0;
      }
      teardownSession(active.activated);
    };

    const handleKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === "Escape") {
        const active = sessionRef.current;
        if (!active) return;
        if (active.activated) {
          keyEvent.preventDefault();
          keyEvent.stopPropagation();
        }
        teardownSession(active.activated);
      }
    };

    const handleWindowBlur = () => {
      const active = sessionRef.current;
      if (!active) return;
      teardownSession(active.activated);
    };

    window.addEventListener("pointermove", handlePointerMove, { passive: false });
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", handleWindowBlur);

    cleanupListenersRef.current = () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [enabled, ensureAutoScrollLoop, teardownSession, updateDragFromPointer]);

  const handleRowKeyDown = useCallback((agentId: string, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!enabled) return;
    if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    const currentIds = orderedIdsRef.current;
    const idx = currentIds.indexOf(agentId);
    if (idx < 0) return;
    const nextIdx = event.key === "ArrowUp" ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= currentIds.length) return;
    event.preventDefault();
    event.stopPropagation();
    onReorderRef.current(moveItemInArray(currentIds, idx, nextIdx));
  }, [enabled]);

  const consumeSuppressedClick = useCallback((): boolean => {
    if (!suppressClickRef.current) return false;
    suppressClickRef.current = false;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    return true;
  }, []);

  const getItemDragStyle = useCallback((agentId: string, index: number): CSSProperties | undefined => {
    if (!dragState) return undefined;
    if (dragState.agentId === agentId) {
      return {
        transform: `translate3d(0, ${dragState.offsetY}px, 0) scale(1.015)`,
      };
    }
    const shiftY = computePartnerShiftY(index, dragState.dragIndex, dragState.targetIndex, dragState.dragSlotSize);
    if (shiftY === 0) return undefined;
    return {
      transform: `translate3d(0, ${shiftY}px, 0)`,
    };
  }, [dragState]);

  return {
    listRef,
    isDragging: dragState !== null,
    draggingAgentId: dragState?.agentId ?? null,
    setItemRef,
    handleRowPointerDown,
    handleRowKeyDown,
    consumeSuppressedClick,
    getItemDragStyle,
  };
}
