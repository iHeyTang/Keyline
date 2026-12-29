import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  hitTestProjectDropTarget,
  isSameTaskProject,
  normalizeTaskProjectId,
  shouldActivateTaskDrag,
} from "./task-project-move-model";

const TASK_DRAG_ACTIVATION_PX = 6;
const PROJECT_DROP_SELECTOR = "[data-project-drop-id]";

export interface DraggingTaskPayload {
  id: string;
  title: string;
  projectId?: string | null;
}

export interface TaskDragRenderState {
  matterId: string;
  title: string;
  currentProjectId: string | null;
  clientX: number;
  clientY: number;
  hoverProjectId: string | null;
}

interface ActiveTaskDragSession {
  matterId: string;
  title: string;
  currentProjectId: string | null;
  pointerId: number;
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  activated: boolean;
  hoverProjectId: string | null;
  dropTargets: Array<{ projectId: string; rect: DOMRect }>;
  rafId: number;
}

function clipRectToScrollAncestors(node: HTMLElement, rect: DOMRect): DOMRect | null {
  let left = rect.left;
  let right = rect.right;
  let top = rect.top;
  let bottom = rect.bottom;
  let ancestor = node.parentElement;
  while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
    const style = window.getComputedStyle(ancestor);
    const clipsY = style.overflowY === "auto" || style.overflowY === "scroll" || style.overflowY === "hidden" || style.overflowY === "clip";
    const clipsX = style.overflowX === "auto" || style.overflowX === "scroll" || style.overflowX === "hidden" || style.overflowX === "clip";
    if (clipsY || clipsX) {
      const aRect = ancestor.getBoundingClientRect();
      if (clipsX) {
        left = Math.max(left, aRect.left);
        right = Math.min(right, aRect.right);
      }
      if (clipsY) {
        top = Math.max(top, aRect.top);
        bottom = Math.min(bottom, aRect.bottom);
      }
      if (right <= left || bottom <= top) return null;
    }
    ancestor = ancestor.parentElement;
  }
  return new DOMRect(left, top, right - left, bottom - top);
}

function collectProjectDropRects(): Array<{ projectId: string; rect: DOMRect }> {
  if (typeof document === "undefined") return [];
  const nodes = document.querySelectorAll<HTMLElement>(PROJECT_DROP_SELECTOR);
  const targets: Array<{ projectId: string; rect: DOMRect }> = [];
  for (const node of nodes) {
    const projectId = node.dataset.projectDropId?.trim();
    if (!projectId) continue;
    const rawRect = node.getBoundingClientRect();
    if (rawRect.width <= 0 || rawRect.height <= 0) continue;
    const clipped = clipRectToScrollAncestors(node, rawRect);
    if (!clipped) continue;
    targets.push({ projectId, rect: clipped });
  }
  return targets;
}

/**
 * Pointer-based drag-and-drop from a task rail row onto a sidebar project row.
 * Uses pure window pointer events (no HTML5 DnD) for reliable behavior in
 * macOS Tauri WKWebView and clean coexistence with click selection.
 */
export function useTaskProjectDrag({
  enabled,
  onDropTaskOnProject,
}: {
  enabled: boolean;
  onDropTaskOnProject: (matterId: string, projectId: string) => void;
}) {
  const sessionRef = useRef<ActiveTaskDragSession | null>(null);
  const ghostElRef = useRef<HTMLDivElement | null>(null);
  const cleanupListenersRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const onDropRef = useRef(onDropTaskOnProject);
  onDropRef.current = onDropTaskOnProject;

  const [dragState, setDragState] = useState<TaskDragRenderState | null>(null);

  const ghostRef = useCallback((el: HTMLDivElement | null) => {
    ghostElRef.current = el;
    const session = sessionRef.current;
    if (el && session && session.activated) {
      el.style.transform = `translate3d(${Math.round(session.clientX + 14)}px, ${Math.round(session.clientY + 12)}px, 0)`;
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
    const active = sessionRef.current;
    if (active && active.rafId !== 0) {
      cancelAnimationFrame(active.rafId);
      active.rafId = 0;
    }
    cleanupListenersRef.current?.();
    cleanupListenersRef.current = null;
    sessionRef.current = null;
    if (wasActivated) {
      restoreBodyStyles();
      armSuppressNextClick();
      setDragState(null);
    }
  }, [armSuppressNextClick, restoreBodyStyles]);

  const cancelActiveDrag = useCallback(() => {
    const session = sessionRef.current;
    if (!session) return;
    teardownSession(session.activated);
  }, [teardownSession]);

  useEffect(() => {
    if (!enabled && sessionRef.current) {
      cancelActiveDrag();
    }
  }, [enabled, cancelActiveDrag]);

  useEffect(() => () => {
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    const session = sessionRef.current;
    if (session) {
      cleanupListenersRef.current?.();
      cleanupListenersRef.current = null;
      sessionRef.current = null;
      if (session.activated) restoreBodyStyles();
    }
  }, [restoreBodyStyles]);

  const handleTaskPointerDown = useCallback((
    matter: DraggingTaskPayload,
    event: ReactPointerEvent<HTMLElement>,
  ) => {
    if (!enabled) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (sessionRef.current) return;

    const target = event.target as HTMLElement | null;
    if (target?.closest("button, a, input, textarea, select, [data-no-task-drag]")) return;

    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    suppressClickRef.current = false;

    const session: ActiveTaskDragSession = {
      matterId: matter.id,
      title: matter.title,
      currentProjectId: normalizeTaskProjectId(matter.projectId),
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      clientX: event.clientX,
      clientY: event.clientY,
      activated: false,
      hoverProjectId: null,
      dropTargets: [],
      rafId: 0,
    };
    sessionRef.current = session;

    const flushFrame = (forceCommit = false) => {
      session.rafId = 0;
      if (sessionRef.current !== session || !session.activated) return;
      const { clientX, clientY } = session;
      if (ghostElRef.current) {
        ghostElRef.current.style.transform = `translate3d(${Math.round(clientX + 14)}px, ${Math.round(clientY + 12)}px, 0)`;
      }
      const nextHoverProjectId = hitTestProjectDropTarget({ x: clientX, y: clientY }, session.dropTargets);
      if (forceCommit || nextHoverProjectId !== session.hoverProjectId) {
        session.hoverProjectId = nextHoverProjectId;
        setDragState({
          matterId: session.matterId,
          title: session.title,
          currentProjectId: session.currentProjectId,
          clientX,
          clientY,
          hoverProjectId: nextHoverProjectId,
        });
      }
    };

    const handlePointerMove = (moveEvent: PointerEvent) => {
      if (sessionRef.current !== session || moveEvent.pointerId !== session.pointerId) return;
      session.clientX = moveEvent.clientX;
      session.clientY = moveEvent.clientY;
      let justActivated = false;
      if (!session.activated) {
        if (!shouldActivateTaskDrag(
          { x: session.startX, y: session.startY },
          { x: moveEvent.clientX, y: moveEvent.clientY },
          TASK_DRAG_ACTIVATION_PX,
        )) {
          return;
        }
        session.activated = true;
        justActivated = true;
        session.dropTargets = collectProjectDropRects();
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
        window.getSelection()?.removeAllRanges();
      }
      moveEvent.preventDefault();
      if (justActivated) {
        flushFrame(true);
        return;
      }
      if (session.rafId === 0) {
        session.rafId = requestAnimationFrame(() => flushFrame(false));
      }
    };

    const finishDrag = (commit: boolean) => {
      if (sessionRef.current !== session) return;
      const wasActivated = session.activated;
      const targetProjectId = session.hoverProjectId;
      const currentProjectId = session.currentProjectId;
      const matterId = session.matterId;
      teardownSession(wasActivated);
      if (commit && wasActivated && targetProjectId && !isSameTaskProject(currentProjectId, targetProjectId)) {
        onDropRef.current(matterId, targetProjectId);
      }
    };

    const handlePointerUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== session.pointerId) return;
      finishDrag(true);
    };

    const handlePointerCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== session.pointerId) return;
      finishDrag(false);
    };

    const handleKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === "Escape" && session.activated) {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        finishDrag(false);
      }
    };

    const handleBlur = () => {
      finishDrag(false);
    };

    window.addEventListener("pointermove", handlePointerMove, { passive: false });
    window.addEventListener("pointerup", handlePointerUp, true);
    window.addEventListener("pointercancel", handlePointerCancel, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", handleBlur);
    cleanupListenersRef.current = () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp, true);
      window.removeEventListener("pointercancel", handlePointerCancel, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", handleBlur);
    };
  }, [enabled, teardownSession]);

  const consumeSuppressedClick = useCallback(() => {
    if (!suppressClickRef.current) return false;
    suppressClickRef.current = false;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    return true;
  }, []);

  return {
    dragState,
    ghostRef,
    draggingMatterId: dragState?.matterId ?? null,
    hoverProjectId: dragState?.hoverProjectId ?? null,
    handleTaskPointerDown,
    consumeSuppressedClick,
    cancelActiveDrag,
  };
}
