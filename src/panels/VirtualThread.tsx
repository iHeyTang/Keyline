import { useLayoutEffect, useReducer, useRef, type ReactNode } from "react";
import type { ConversationStreamScrollController } from "./conversation-stream-scroll";
import { rowAtOffset, threadLayout, threadWindow, windowTop, type RowAnchor, type VirtualRow } from "./virtual-thread";

interface ThreadProps<T extends VirtualRow> {
  rows: readonly T[];
  scroll: ConversationStreamScrollController;
  focusKey?: string;
  children: (row: T) => ReactNode;
}

/** Window variable-height messages in normal flow. Keep measurement and scroll
 * events local to the list so scrolling doesn't rerender the rest of the desk. */
export function VirtualThread<T extends VirtualRow>({ rows, scroll, focusKey, children }: ThreadProps<T>) {
  const { streamEl, isPinned, unpin } = scroll;
  const list = useRef<HTMLDivElement>(null);
  const sizes = useRef(new Map<string, number>());
  const viewport = useRef({ gap: 22, height: 800, width: 0, anchor: null as RowAnchor | null });
  const [, redraw] = useReducer(n => n + 1, 0);
  const layout = threadLayout(rows, sizes.current, viewport.current.gap);
  const { height, anchor } = viewport.current;
  const inset = Math.min(100, height * 0.22);
  const top = windowTop(layout, height, anchor, focusKey);
  const { start, end, before, after } = threadWindow(layout, top, height);

  useLayoutEffect(() => {
    if (focusKey) unpin();
  }, [focusKey, unpin]);

  useLayoutEffect(() => {
    const root = list.current;
    if (!root || !streamEl) return;
    const view = viewport.current;
    const elements = Array.from(root.children) as HTMLElement[];
    const byKey = new Map(elements.map(element => [element.dataset.virtualKey!, element]));
    let current = layout;
    // Measuring may change the range. Never recursively set state during
    // layout, even when media or WebKit's fractional scroll position changes.
    let frame: number | undefined;
    const scheduleWindow = () => {
      if (frame !== undefined) return;
      frame = window.requestAnimationFrame(() => {
        frame = undefined;
        redraw();
      });
    };
    const checkWindow = () => {
      const next = threadWindow(current, windowTop(current, view.height, view.anchor, focusKey), view.height);
      if (next.start !== start || next.end !== end ||
          Math.abs(next.before - before) > 0.5 || Math.abs(next.after - after) > 0.5) {
        scheduleWindow();
      }
    };
    const update = () => {
      const y = streamEl.getBoundingClientRect().top - root.getBoundingClientRect().top;
      let row = rowAtOffset(current.offsets, y);
      // When scrolling up through a gap the first newer row stays in place.
      // The gap itself moves as more of the missing range is fetched.
      const gapIndex = current.indices.get("history-gap");
      if (gapIndex !== undefined && gapIndex + 1 < rows.length &&
          current.offsets[gapIndex + 1]! >= y && current.offsets[gapIndex]! - y < view.height / 2) {
        row = gapIndex + 1;
      }
      view.anchor = rows[row] ? { key: rows[row].key, top: current.offsets[row]! - y } : null;
      checkWindow();
    };
    const measure = () => {
      if (!root.clientWidth || !streamEl.clientHeight) return;
      const width = root.clientWidth;
      const gap = parseFloat(getComputedStyle(root).rowGap) || 0;
      let changed = gap !== view.gap || view.width !== width;
      if (view.width !== width) sizes.current.clear();
      view.width = width;
      view.height = streamEl.clientHeight;
      view.gap = gap;
      for (const element of elements) {
        const key = element.dataset.virtualKey!;
        const size = element.getBoundingClientRect().height;
        if (sizes.current.get(key) !== size) {
          sizes.current.set(key, size);
          changed = true;
        }
      }
      if (changed) current = threadLayout(rows, sizes.current, gap);
      if (Math.abs(current.offsets[start]! - before) > 0.5) {
        // A width change invalidates offscreen sizes. Rebuild the spacer
        // before reading a new anchor in the resized coordinate system.
        scheduleWindow();
        return;
      }

      // Preserve the same visible row across prepends, image loads, trace
      // expansion and sidebar resizes. Explicit navigation takes precedence.
      const keep = focusKey ? { key: focusKey, top: inset } : view.anchor;
      const element = keep && byKey.get(keep.key);
      if (keep && element && (focusKey || !isPinned())) {
        const delta = element.getBoundingClientRect().top - streamEl.getBoundingClientRect().top - keep.top;
        if (Math.abs(delta) > 0.75) streamEl.scrollTop += delta;
      }
      if (!focusKey && isPinned()) {
        // The shared scroll controller follows the bottom after this layout.
        view.anchor = null;
        checkWindow();
      } else update();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(streamEl);
    for (const element of elements) observer.observe(element);
    streamEl.addEventListener("scroll", update, { passive: true });
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      observer.disconnect();
      streamEl.removeEventListener("scroll", update);
    };
  }, [rows, layout, streamEl, isPinned, focusKey, inset, start, end, before, after]);

  return (
    <div className="pp-virtual-thread" ref={list} style={{ paddingTop: before, paddingBottom: after }}>
      {rows.slice(start, end).map(row => (
        <div className="pp-task-thread-inner" key={row.key} data-virtual-key={row.key}
          data-space-before={row.spaceBefore} data-prompt-id={row.promptId}>
          {children(row)}
        </div>
      ))}
    </div>
  );
}
