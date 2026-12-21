import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type UIEvent,
} from "react";

export const DEFAULT_PIN_BOTTOM_THRESHOLD = 56;

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ConversationScrollState {
  pinned: boolean;
  lastScrollTop: number;
  lastScrollHeight: number;
  lastClientHeight: number;
  /** True while a programmatic smooth-scroll toward bottom is in progress. */
  scrollingToBottom: boolean;
}

export function createConversationScrollState(pinned = true): ConversationScrollState {
  return {
    pinned,
    lastScrollTop: 0,
    lastScrollHeight: 0,
    lastClientHeight: 0,
    scrollingToBottom: false,
  };
}

export function distanceFromBottom(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
}

export function isNearBottom(
  metrics: ScrollMetrics,
  threshold = DEFAULT_PIN_BOTTOM_THRESHOLD,
): boolean {
  return distanceFromBottom(metrics) <= threshold;
}

export function applyProgrammaticPin(
  _state: ConversationScrollState,
  metrics: ScrollMetrics,
  smooth = false,
  threshold = DEFAULT_PIN_BOTTOM_THRESHOLD,
): ConversationScrollState {
  return {
    pinned: true,
    scrollingToBottom: smooth && !isNearBottom(metrics, threshold),
    lastScrollTop: metrics.scrollTop,
    lastScrollHeight: metrics.scrollHeight,
    lastClientHeight: metrics.clientHeight,
  };
}

export function applyUnpin(
  state: ConversationScrollState,
  metrics?: ScrollMetrics,
): ConversationScrollState {
  return {
    pinned: false,
    scrollingToBottom: false,
    lastScrollTop: metrics ? metrics.scrollTop : state.lastScrollTop,
    lastScrollHeight: metrics ? metrics.scrollHeight : state.lastScrollHeight,
    lastClientHeight: metrics ? metrics.clientHeight : state.lastClientHeight,
  };
}

/**
 * Transitions scroll-pin state on a DOM `scroll` event.
 *
 * Key invariants:
 * - Reaching within `threshold` of the bottom always pins back to bottom.
 * - Upward scrolling releases the pin unless the browser clamped to the old
 *   content's bottom while growing the viewport.
 * - Delayed events from an automatic scroll and layout growth preserve the pin.
 */
export function applyScrollEvent(
  state: ConversationScrollState,
  metrics: ScrollMetrics,
  threshold = DEFAULT_PIN_BOTTOM_THRESHOLD,
): ConversationScrollState {
  if (isNearBottom(metrics, threshold)) {
    return {
      pinned: true,
      scrollingToBottom: false,
      lastScrollTop: metrics.scrollTop,
      lastScrollHeight: metrics.scrollHeight,
      lastClientHeight: metrics.clientHeight,
    };
  }

  const movedUp = metrics.scrollTop < state.lastScrollTop - 2;
  const layoutExpanded =
    metrics.scrollHeight > state.lastScrollHeight + 2
    || metrics.clientHeight < state.lastClientHeight - 2;

  if (state.scrollingToBottom) {
    return {
      pinned: !movedUp,
      scrollingToBottom: !movedUp,
      lastScrollTop: metrics.scrollTop,
      lastScrollHeight: metrics.scrollHeight,
      lastClientHeight: metrics.clientHeight,
    };
  }

  if (state.pinned) {
    const samePosition = Math.abs(metrics.scrollTop - state.lastScrollTop) <= 2;
    // The viewport can grow (for example when an approval panel collapses)
    // before historical or streaming content finishes reflowing. The queued
    // scroll event then reports the clamp against the previous content height.
    const oldContentBottom = Math.max(0, state.lastScrollHeight - metrics.clientHeight);
    const clampedToOldBottom = movedUp && metrics.clientHeight > state.lastClientHeight
      && Math.abs(metrics.scrollTop - oldContentBottom) <= 2;
    const keepPinned = samePosition || clampedToOldBottom || (!movedUp && layoutExpanded);
    return {
      pinned: keepPinned,
      scrollingToBottom: false,
      lastScrollTop: metrics.scrollTop,
      lastScrollHeight: metrics.scrollHeight,
      lastClientHeight: metrics.clientHeight,
    };
  }

  return {
    pinned: false,
    scrollingToBottom: false,
    lastScrollTop: metrics.scrollTop,
    lastScrollHeight: metrics.scrollHeight,
    lastClientHeight: metrics.clientHeight,
  };
}

function readScrollMetrics(el: HTMLElement): ScrollMetrics {
  return {
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  };
}

export interface UseConversationStreamScrollOptions {
  /** Changing this key resets pin state to bottom (e.g. opening another task or channel). */
  resetKey: string;
  /** Lightweight content version that updates when messages/entries stream or load. */
  contentVersion: string | number;
  threshold?: number;
}

export interface ConversationStreamScrollController {
  streamEl: HTMLDivElement | null;
  contentEl: HTMLDivElement | null;
  streamRef: (el: HTMLDivElement | null) => void;
  contentRef: (el: HTMLDivElement | null) => void;
  showLatest: boolean;
  handleScroll: (event: UIEvent<HTMLDivElement>) => void;
  scrollToBottom: (behavior?: "instant" | "smooth") => void;
  unpin: () => void;
  isPinned: () => boolean;
}

/**
 * Keeps any conversation stream pinned to its newest messages on open, switch,
 * async hydration, streaming growth, and container resizes, while immediately
 * yielding control as soon as the user scrolls up to inspect earlier history.
 */
export function useConversationStreamScroll({
  resetKey,
  contentVersion,
  threshold = DEFAULT_PIN_BOTTOM_THRESHOLD,
}: UseConversationStreamScrollOptions): ConversationStreamScrollController {
  const [streamEl, setStreamEl] = useState<HTMLDivElement | null>(null);
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null);
  const [showLatest, setShowLatest] = useState(false);

  const streamElRef = useRef<HTMLDivElement | null>(null);
  const smoothTimerRef = useRef<number | null>(null);
  const stateRef = useRef<ConversationScrollState>(createConversationScrollState(true));

  const clearSmoothTimer = useCallback(() => {
    if (smoothTimerRef.current !== null) {
      window.clearTimeout(smoothTimerRef.current);
      smoothTimerRef.current = null;
    }
  }, []);

  const streamRef = useCallback((el: HTMLDivElement | null) => {
    streamElRef.current = el;
    setStreamEl((prev) => (prev === el ? prev : el));
  }, []);

  const contentRef = useCallback((el: HTMLDivElement | null) => {
    setContentEl((prev) => (prev === el ? prev : el));
  }, []);

  const snapToBottomNow = useCallback((el: HTMLDivElement) => {
    clearSmoothTimer();
    el.scrollTop = el.scrollHeight;
    stateRef.current = applyProgrammaticPin(
      stateRef.current,
      readScrollMetrics(el),
      false,
      threshold,
    );
    setShowLatest(false);
  }, [clearSmoothTimer, threshold]);

  const scrollToBottom = useCallback((behavior: "instant" | "smooth" = "instant") => {
    const el = streamElRef.current;
    if (!el) {
      clearSmoothTimer();
      stateRef.current = createConversationScrollState(true);
      setShowLatest(false);
      return;
    }
    if (behavior === "smooth" && typeof el.scrollTo === "function") {
      clearSmoothTimer();
      stateRef.current = applyProgrammaticPin(
        stateRef.current,
        readScrollMetrics(el),
        true,
        threshold,
      );
      setShowLatest(false);
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      smoothTimerRef.current = window.setTimeout(() => {
        smoothTimerRef.current = null;
        const curr = streamElRef.current;
        if (curr && stateRef.current.pinned && stateRef.current.scrollingToBottom) {
          snapToBottomNow(curr);
        }
      }, 550);
      return;
    }
    snapToBottomNow(el);
  }, [clearSmoothTimer, snapToBottomNow, threshold]);

  const unpin = useCallback(() => {
    clearSmoothTimer();
    const el = streamElRef.current;
    const metrics = el ? readScrollMetrics(el) : undefined;
    stateRef.current = applyUnpin(stateRef.current, metrics);
    if (metrics) {
      setShowLatest(!isNearBottom(metrics, threshold));
    }
  }, [clearSmoothTimer, threshold]);

  const isPinned = useCallback(() => stateRef.current.pinned, []);

  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const metrics = readScrollMetrics(el);
    const next = applyScrollEvent(stateRef.current, metrics, threshold);
    if (next.pinned && !next.scrollingToBottom && !isNearBottom(metrics, threshold)) {
      snapToBottomNow(el);
      return;
    }
    if (!next.scrollingToBottom) clearSmoothTimer();
    stateRef.current = next;
    setShowLatest(!next.pinned);
  }, [clearSmoothTimer, snapToBottomNow, threshold]);

  useEffect(() => clearSmoothTimer, [clearSmoothTimer]);

  // Opening a conversation, switching target, or remounting the stream always starts at the latest message.
  useLayoutEffect(() => {
    stateRef.current = createConversationScrollState(true);
    setShowLatest(false);
    if (!streamEl) return;
    snapToBottomNow(streamEl);
    const rafId = window.requestAnimationFrame(() => {
      if (stateRef.current.pinned && streamElRef.current === streamEl) {
        snapToBottomNow(streamEl);
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [resetKey, streamEl, snapToBottomNow]);

  // Follow newly committed messages/entries synchronously before paint when pinned.
  useLayoutEffect(() => {
    if (!streamEl || !stateRef.current.pinned || stateRef.current.scrollingToBottom) return;
    snapToBottomNow(streamEl);
  }, [contentVersion, streamEl, snapToBottomNow]);

  // Follow async layout growth (streaming markdown, images, charts, sidebar reflows) when pinned.
  useEffect(() => {
    if (!streamEl || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (streamElRef.current !== streamEl) return;
      if (stateRef.current.pinned && !stateRef.current.scrollingToBottom) {
        snapToBottomNow(streamEl);
      } else if (!stateRef.current.pinned) {
        const metrics = readScrollMetrics(streamEl);
        if (isNearBottom(metrics, threshold)) {
          stateRef.current = applyProgrammaticPin(stateRef.current, metrics, false, threshold);
          setShowLatest(false);
        }
      }
    });
    observer.observe(streamEl);
    if (contentEl && contentEl !== streamEl) {
      observer.observe(contentEl);
    }
    return () => observer.disconnect();
  }, [streamEl, contentEl, snapToBottomNow, threshold]);

  return {
    streamEl,
    contentEl,
    streamRef,
    contentRef,
    showLatest,
    handleScroll,
    scrollToBottom,
    unpin,
    isPinned,
  };
}
