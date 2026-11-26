import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Button, SegmentedCapsule, Tooltip } from "../../packages/ui/index.js";
import { AgentTopicGlyph } from "./AgentGlyph";
import "./agent-workbench.css";

const minWidth = 300;
const defaultWidth = 376;
const compactWidth = 730;
const preference = "keyline.agent.workbench";

function readSetting(name: string) {
  try { return localStorage.getItem(preference + name); } catch { return null; }
}

function saveSetting(name: string, value: string) {
  try { localStorage.setItem(preference + name, value); } catch { /* Storage can be unavailable in private views. */ }
}

export function useWorkbenchLayout() {
  const container = useRef<HTMLDivElement>(null);
  const [frameWidth, setFrameWidth] = useState(() => window.innerWidth);
  const [wideOpen, setWideOpen] = useState(() => readSetting(".open") !== "false");
  const [compactOpen, setCompactOpen] = useState(false);
  const [requestedWidth, setRequestedWidth] = useState(() => Number(readSetting(".width")) || defaultWidth);
  useLayoutEffect(() => {
    const frame = container.current;
    if (!frame) return;
    const measure = () => { if (frame.clientWidth) setFrameWidth(frame.clientWidth); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);
  const compact = frameWidth < compactWidth;
  const maxWidth = Math.max(minWidth, Math.min(760, frameWidth - 395));
  const width = Math.max(minWidth, Math.min(maxWidth, requestedWidth));
  const open = compact ? compactOpen : wideOpen;
  const show = useCallback((value: boolean, remember = false) => {
    if (compact) setCompactOpen(value);
    else {
      setWideOpen(value);
      if (remember) saveSetting(".open", String(value));
    }
  }, [compact]);
  function resize(value: number, remember: boolean) {
    const next = Math.max(minWidth, Math.min(maxWidth, Math.round(value)));
    setRequestedWidth(next);
    if (remember) saveSetting(".width", String(next));
  }
  return { container, open, compact, show, width, maxWidth, resize };
}

export function WorkbenchIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.25" strokeLinejoin="round" aria-hidden="true">
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" /><path d="M9.5 3v10" />
  </svg>;
}

export function WorkbenchPanel({ children }: { children: ReactNode }) {
  return <div className="agent-workbench-frame">
    <div className="agent-workbench-sheet">{children}</div>
  </div>;
}

export function WorkbenchBackButton({ label, onClick }: {
  label: string;
  onClick(): void;
}) {
  return <Tooltip content="返回" renderAnchor={(props) =>
    <Button {...props} variant="text" size="small" iconOnly aria-label={label} onClick={onClick}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9.5 3.5-4.5 4.5 4.5 4.5" /></svg>
    </Button>} />;
}

export function AgentWorkbench({ layout, id, tab, onTab, detailTitle, detailMeta, onBack, children }: {
  layout: ReturnType<typeof useWorkbenchLayout>;
  id: string;
  tab: "tasks" | "topics";
  onTab(tab: "tasks" | "topics"): void;
  detailTitle?: string;
  detailMeta?: string;
  onBack?(): void;
  children: ReactNode;
}) {
  const [resizing, setResizing] = useState(false);
  const dragStart = useRef<{ x: number; width: number } | null>(null);
  function drag(event: PointerEvent<HTMLDivElement>, end: boolean) {
    if (!dragStart.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    layout.resize(dragStart.current.width + dragStart.current.x - event.clientX, end);
    if (end) {
      dragStart.current = null;
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }
  function keyResize(event: KeyboardEvent<HTMLDivElement>) {
    const values: Record<string, number> = {
      ArrowLeft: layout.width + 24, ArrowRight: layout.width - 24, Home: minWidth, End: layout.maxWidth,
    };
    if (!(event.key in values)) return;
    event.preventDefault();
    layout.resize(values[event.key], true);
  }
  return <aside className="agent-workbench" id={id} aria-label="工作台" data-open={layout.open} data-resizing={resizing || undefined} inert={!layout.open}
    style={{ "--workbench-width": layout.width + "px" } as CSSProperties}>
    {!layout.compact && <div className="agent-workbench-divider" role="separator" aria-label="调整工作台宽度"
      aria-orientation="vertical" aria-valuemin={minWidth} aria-valuemax={layout.maxWidth} aria-valuenow={layout.width} tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        // Resizing owns this gesture, including when the pointer crosses selectable text.
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        setResizing(true);
        dragStart.current = { x: event.clientX, width: layout.width };
        event.currentTarget.setPointerCapture(event.pointerId);
      }} onPointerMove={(event) => drag(event, false)} onPointerUp={(event) => drag(event, true)}
      onLostPointerCapture={() => { dragStart.current = null; setResizing(false); }} onKeyDown={keyResize}
      onDoubleClick={() => layout.resize(defaultWidth, true)} />}
    <WorkbenchPanel>
      <header className="agent-workbench-bar">
        {onBack ? <>
          <WorkbenchBackButton label="返回工作台上一级" onClick={onBack} />
          <h2 title={detailTitle} tabIndex={-1}>{detailTitle}</h2>
          {detailMeta && <span className="agent-workbench-detail-meta">{detailMeta}</span>}
        </> : <SegmentedCapsule aria-label="工作台视图">
          <Button variant="capsule" aria-pressed={tab === "tasks"} onClick={() => onTab("tasks")}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
              stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
              <path d="m2 4.5 1.25 1.25L5.75 3M8 4.5h5.5M2 10.5l1.25 1.25 2.5-2.75M8 10.5h5.5" />
            </svg>任务
          </Button>
          <Button variant="capsule" aria-pressed={tab === "topics"} onClick={() => onTab("topics")}>
            <AgentTopicGlyph create={false} />话题
          </Button>
        </SegmentedCapsule>}
      </header>
      {children}
    </WorkbenchPanel>
  </aside>;
}
