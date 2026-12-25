import { useLayoutEffect, useReducer, useRef, type ReactNode } from "react";
import {
  DEFAULT_PIN_BOTTOM_THRESHOLD,
  distanceFromBottom,
  type ConversationStreamScrollController,
} from "./conversation-stream-scroll";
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
/**
 * Keep normal-to-long conversation threads fully mounted in normal DOM flow so macOS
 * WKWebView's async GPU compositor scrolling can never scroll ahead into an empty white
 * `paddingTop` spacer or jank from mid-scroll estimate corrections. Only switch to
 * windowed virtualization for genuinely huge histories (> 150 rows), and even then keep
 * a generous overscan buffer.
 */
const VIRTUALIZE_ROW_THRESHOLD = 150;

function computeOverscanBuffer(height: number): number {
  return Math.max(1800, height * 2.5);
}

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
  const virtualized = rows.length > VIRTUALIZE_ROW_THRESHOLD;
  const layout = threadLayout(rows, sizes.current, viewport.current.gap);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const { height, anchors } = viewport.current;
  const inset = Math.min(100, height * 0.22);
  const top = virtualized
    ? windowTop(layout, height, !focusKey && isPinned() ? [] : anchors, focusKey, rows)
    : 0;
  const { start, end, before, after } = virtualized
    ? threadWindow(layout, top, height, computeOverscanBuffer(height))
    : { start: 0, end: rows.length, before: 0, after: 0 };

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
    const checkWindow = (immediate: boolean, fromScrollEvent = false) => {
      if (!virtualized) return;
      // Native scroll listeners run before React's delegated `onScroll` updates `isPinned()`.
      // Check actual distance from bottom on scroll events so the very first upward scroll
      // frame starts expanding the window immediately instead of waiting an extra frame.
      const pinnedNow = !focusKey && isPinned()
        && (!fromScrollEvent || distanceFromBottom(streamEl) <= DEFAULT_PIN_BOTTOM_THRESHOLD);
      const activeAnchors = pinnedNow ? [] : view.anchors;
      const next = threadWindow(
        current,
        windowTop(current, view.height, activeAnchors, focusKey, rows),
        view.height,
        computeOverscanBuffer(view.height),
      );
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
    const update = (immediate = false, fromScrollEvent = false) => {
      const streamTop = streamEl.getBoundingClientRect().top;
      const streamBottom = streamTop + view.height;
      const scrollTop = streamEl.scrollTop;
      const y = streamTop - root.getBoundingClientRect().top;

      // Capture a priority stack of visible rows, preferring mounted DOM rows that
      // intersect the viewport. Store scroll-invariant `docTop` alongside viewport `top`
      // so restoring scroll on prepend or resize never fights concurrent trackpad scrolling.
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
          const relTop = el.getBoundingClientRect().top - streamTop;
          nextAnchors.push({
            key: el.dataset.virtualKey!,
            top: relTop,
            docTop: relTop + scrollTop,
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
          if (mounted) {
            const relTop = mounted.getBoundingClientRect().top - streamTop;
            nextAnchors.push({ key, top: relTop, docTop: relTop + scrollTop });
          } else {
            nextAnchors.push({ key, top: current.offsets[i]! - y });
          }
        }
      }

      view.anchors = nextAnchors;
      checkWindow(immediate, fromScrollEvent);
    };
    const restoreAnchorScroll = () => {
      if (focusKey) {
        const element = byKey.get(focusKey);
        if (element) {
          const delta = element.getBoundingClientRect().top - streamEl.getBoundingClientRect().top - inset;
          if (Math.abs(delta) > 0.75) streamEl.scrollTop += delta;
        }
        return;
      }
      if (isPinned()) return;
      const resolved = resolveVirtualAnchor(current, view.anchors, rows);
      const keep = resolved?.anchor;
      const element = keep && byKey.get(keep.key);
      if (!keep || !element) return;
      const streamTop = streamEl.getBoundingClientRect().top;
      const relTop = element.getBoundingClientRect().top - streamTop;
      if (typeof keep.docTop === "number") {
        // Use scroll-invariant document coordinates so only actual shifts above the anchor
        // adjust `scrollTop`, never undoing concurrent trackpad momentum or bottom streaming.
        const currentDocTop = relTop + streamEl.scrollTop;
        const delta = currentDocTop - keep.docTop;
        if (Math.abs(delta) > 0.75) {
          streamEl.scrollTop += delta;
        }
        keep.docTop = currentDocTop;
      } else {
        const delta = relTop - keep.top;
        if (Math.abs(delta) > 0.75) {
          streamEl.scrollTop += delta;
        }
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

      if (layoutShifted) {
        restoreAnchorScroll();
      }

      if (virtualized && Math.abs(current.offsets[start]! - before) > 0.5) {
        scheduleWindow();
        return;
      }

      // Always keep view.anchors fresh from the mounted DOM even while pinned,
      // so clicking "Load earlier" or wheeling up on a short page immediately
      // has an exact pre-prepend anchor instead of falling back to bottom.
      update(false, false);
    };
    const onScroll = () => update(true, true);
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
  }, [rows, virtualized, streamEl, isPinned, focusKey, inset, start, end, before, after]);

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
