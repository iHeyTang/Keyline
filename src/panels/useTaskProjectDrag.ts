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
  activated: boolean;
  hoverProjectId: string | null;
}

function collectProjectDropRects(): Array<{ projectId: string; rect: DOMRect }> {
  if (typeof document === "undefined") return [];
  const nodes = document.querySelectorAll<HTMLElement>(PROJECT_DROP_SELECTOR);
  const targets: Array<{ projectId: string; rect: DOMRect }> = [];
  for (const node of nodes) {
    const projectId = node.dataset.projectDropId?.trim();
    if (!projectId) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    targets.push({ projectId, rect });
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
  const cleanupListenersRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const onDropRef = useRef(onDropTaskOnProject);
  onDropRef.current = onDropTaskOnProject;

  const [dragState, setDragState] = useState<TaskDragRenderState | null>(null);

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
      activated: false,
      hoverProjectId: null,
    };
    sessionRef.current = session;

    const updateHoverAndRender = (clientX: number, clientY: number) => {
      const hoverProjectId = hitTestProjectDropTarget({ x: clientX, y: clientY }, collectProjectDropRects());
      session.hoverProjectId = hoverProjectId;
      setDragState({
        matterId: session.matterId,
        title: session.title,
        currentProjectId: session.currentProjectId,
        clientX,
        clientY,
        hoverProjectId,
      });
    };

    const handlePointerMove = (moveEvent: PointerEvent) => {
      if (sessionRef.current !== session || moveEvent.pointerId !== session.pointerId) return;
      if (!session.activated) {
        if (!shouldActivateTaskDrag(
          { x: session.startX, y: session.startY },
          { x: moveEvent.clientX, y: moveEvent.clientY },
          TASK_DRAG_ACTIVATION_PX,
        )) {
          return;
        }
        session.activated = true;
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
        window.getSelection()?.removeAllRanges();
      }
      moveEvent.preventDefault();
      updateHoverAndRender(moveEvent.clientX, moveEvent.clientY);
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
    draggingMatterId: dragState?.matterId ?? null,
    hoverProjectId: dragState?.hoverProjectId ?? null,
    handleTaskPointerDown,
    consumeSuppressedClick,
    cancelActiveDrag,
  };
}
