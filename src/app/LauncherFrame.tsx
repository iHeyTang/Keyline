import { useRef, type MouseEvent, type PointerEvent, type PropsWithChildren } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useI18n } from "../shared/i18n";
import "./launcher-frame.css";

interface ResizeDrag {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function LauncherFrame({ children }: PropsWithChildren) {
  const { tr } = useI18n();
  const drag = useRef<ResizeDrag | null>(null);
  const latestSize = useRef<{ width: number; height: number } | null>(null);
  const animationFrame = useRef<number | null>(null);
  const mac = navigator.platform.startsWith("Mac");

  function moveWindow(event: MouseEvent<HTMLDivElement>) {
    if (event.button !== 0 || event.defaultPrevented || !(event.target instanceof Element)) return;
    if (event.target.closest("button, input, textarea, select, a, summary, [contenteditable], [role=button]")) return;
    if (!event.target.closest(".search-field, .extension-view-header, .launcher-status-bar")) return;
    void getCurrentWindow().startDragging().catch(console.error);
  }

  function beginResize(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    if (!mac) {
      void getCurrentWindow().startResizeDragging("SouthEast").catch(console.error);
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.screenX, y: event.screenY, width: window.innerWidth, height: window.innerHeight };
  }

  function updateResize(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (!start) return;
    latestSize.current = {
      width: Math.round(start.width + event.screenX - start.x),
      height: Math.round(start.height + event.screenY - start.y),
    };
    if (animationFrame.current !== null) return;
    animationFrame.current = requestAnimationFrame(sendResize);
  }

  function sendResize() {
    animationFrame.current = null;
    const size = latestSize.current;
    latestSize.current = null;
    if (size) void invoke("resize_launcher", size).catch(console.error);
  }

  function finishResize(event: PointerEvent<HTMLDivElement>) {
    updateResize(event);
    drag.current = null;
    if (animationFrame.current !== null) {
      cancelAnimationFrame(animationFrame.current);
      sendResize();
    }
  }

  return (
    <div className="launcher-frame" onMouseDown={moveWindow}>
      {children}
      <div className="launcher-resize-grip" title={tr("拖动调整窗口大小", "Drag to resize window")} aria-hidden="true"
        onPointerDown={beginResize} onPointerMove={updateResize}
        onPointerUp={finishResize}
        onLostPointerCapture={() => { drag.current = null; }} />
    </div>
  );
}
