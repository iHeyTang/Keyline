import { useLayoutEffect, useReducer, useRef, type ReactNode } from "react";
import type { ConversationStreamScrollController } from "./conversation-stream-scroll";
import {
  resolveVirtualAnchor,
  rowAtOffset,
  threadLayout,
  threadWindow,
  windowTop,
  type RowAnchor,
  type VirtualRow,
} from "./virtual-thread";

interface ThreadProps<T extends VirtualRow> {
  rows: readonly T[];
  scroll: ConversationStreamScrollController;
  focusKey?: string;
  children: (row: T) => ReactNode;
}

const MAX_FALLBACK_ANCHORS = 6;

/** Window variable-height messages in normal flow. Keep measurement and scroll
 * events local to the list so scrolling doesn't rerender the rest of the desk. */
export function VirtualThread<T extends VirtualRow>({ rows, scroll, focusKey, children }: ThreadProps<T>) {
  const { streamEl, isPinned, unpin } = scroll;
  const list = useRef<HTMLDivElement>(null);
  const sizes = useRef(new Map<string, number>());
  const viewport = useRef({ gap: 22, height: 800, width: 0, anchors: [] as RowAnchor[] });
  const prevStateRef = useRef<{
    rows: readonly T[];
    start: number;
    before: number;
    rootOffset: number | null;
  } | null>(null);
  const [, redraw] = useReducer(n => n + 1, 0);
  const layout = threadLayout(rows, sizes.current, viewport.current.gap);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const { height, anchors } = viewport.current;
  const inset = Math.min(100, height * 0.22);
  const top = windowTop(layout, height, !focusKey && isPinned() ? [] : anchors, focusKey, rows);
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
    let current = layoutRef.current;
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
    const checkWindow = (immediate: boolean) => {
      const activeAnchors = !focusKey && isPinned() ? [] : view.anchors;
      const next = threadWindow(current, windowTop(current, view.height, activeAnchors, focusKey, rows), view.height);
      if (next.start !== start || next.end !== end ||
          Math.abs(next.before - before) > 0.5 || Math.abs(next.after - after) > 0.5) {
        if (immediate) {
          if (frame !== undefined) {
            window.cancelAnimationFrame(frame);
            frame = undefined;
          }
          redraw();
        } else {
          scheduleWindow();
        }
      }
    };
    const update = (immediate = false) => {
      const streamTop = streamEl.getBoundingClientRect().top;
      const streamBottom = streamTop + view.height;
      const y = streamTop - root.getBoundingClientRect().top;

      // Capture a priority stack of visible rows, preferring mounted DOM rows that
      // intersect the viewport so mounting unmeasured rows above never shoves visible
      // content downward when estimates differ from measured DOM heights.
      const nextAnchors: RowAnchor[] = [];
      let firstVisibleIdx = -1;
      for (let i = 0; i < elements.length; i += 1) {
        const rect = elements[i]!.getBoundingClientRect();
        if (rect.bottom > streamTop && rect.top < streamBottom) {
          firstVisibleIdx = i;
          break;
        }
      }
      if (firstVisibleIdx >= 0) {
        // When scrolling up through a gap the first newer row stays in place.
        const firstEl = elements[firstVisibleIdx]!;
        if (
          firstEl.dataset.virtualKey === "history-gap"
          && firstVisibleIdx + 1 < elements.length
          && firstEl.getBoundingClientRect().top - streamTop < view.height / 2
        ) {
          firstVisibleIdx += 1;
        }
        for (let i = firstVisibleIdx; i < elements.length && nextAnchors.length < MAX_FALLBACK_ANCHORS; i += 1) {
          const el = elements[i]!;
          nextAnchors.push({
            key: el.dataset.virtualKey!,
            top: el.getBoundingClientRect().top - streamTop,
          });
        }
      }

      if (nextAnchors.length === 0) {
        // Scrolled completely outside the mounted slice (into an unmounted spacer).
        // Fall back to estimated layout coordinates at scroll offset y.
        let row = rowAtOffset(current.offsets, y);
        const gapIndex = current.indices.get("history-gap");
        if (gapIndex !== undefined && gapIndex + 1 < rows.length &&
            current.offsets[gapIndex + 1]! >= y && current.offsets[gapIndex]! - y < view.height / 2) {
          row = gapIndex + 1;
        }
        for (let i = row; i < rows.length && nextAnchors.length < MAX_FALLBACK_ANCHORS; i += 1) {
          const key = rows[i]!.key;
          const mounted = byKey.get(key);
          const anchorTop = mounted
            ? mounted.getBoundingClientRect().top - streamTop
            : current.offsets[i]! - y;
          nextAnchors.push({ key, top: anchorTop });
        }
      }

      view.anchors = nextAnchors;
      checkWindow(immediate);
    };
    const restoreAnchorScroll = () => {
      const resolved = focusKey
        ? { anchor: { key: focusKey, top: inset } }
        : resolveVirtualAnchor(current, view.anchors, rows);
      const keep = resolved?.anchor;
      const element = keep && byKey.get(keep.key);
      if (keep && element && (focusKey || !isPinned())) {
        const delta = element.getBoundingClientRect().top - streamEl.getBoundingClientRect().top - keep.top;
        if (Math.abs(delta) > 0.75) streamEl.scrollTop += delta;
      }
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

      const rootOffset = root.getBoundingClientRect().top - streamEl.getBoundingClientRect().top + streamEl.scrollTop;
      const prev = prevStateRef.current;
      const layoutShifted = Boolean(
        focusKey
        || changed
        || !prev
        || prev.rows !== rows
        || prev.start !== start
        || Math.abs(prev.before - before) > 0.5
        || (prev.rootOffset !== null && Math.abs(prev.rootOffset - rootOffset) > 0.5),
      );
      prevStateRef.current = { rows, start, before, rootOffset };

      // Only restore scroll when rows, window, sizes, or content above actually shifted,
      // so spurious ResizeObserver notifications or unrelated parent renders never yank
      // against active trackpad momentum scrolling.
      if (layoutShifted) {
        restoreAnchorScroll();
      }

      if (Math.abs(current.offsets[start]! - before) > 0.5) {
        scheduleWindow();
        return;
      }

      // Always keep view.anchors fresh from the mounted DOM even while pinned,
      // so clicking "Load earlier" or wheeling up on a short page immediately
      // has an exact pre-prepend anchor instead of falling back to bottom.
      update(false);
    };
    const onScroll = () => update(true);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(streamEl);
    for (const element of elements) observer.observe(element);
    streamEl.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      observer.disconnect();
      streamEl.removeEventListener("scroll", onScroll);
    };
  }, [rows, streamEl, isPinned, focusKey, inset, start, end, before, after]);

  return (
    <div
      className="pp-virtual-thread"
      ref={list}
      data-virtual-start={start}
      style={{ paddingTop: before, paddingBottom: after }}
    >
      {rows.slice(start, end).map(row => (
        <div className="pp-task-thread-inner" key={row.key} data-virtual-key={row.key}
          data-space-before={row.spaceBefore} data-prompt-id={row.promptId}>
          {children(row)}
        </div>
      ))}
    </div>
  );
}
