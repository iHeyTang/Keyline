import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  clampScrollTarget,
  getFileScrollPosition,
  saveFileScrollPosition,
} from "./file-preview-scroll-store";

export interface UsePersistentScrollPositionOptions {
  /** Unique key in the bounded LRU scroll store. Pass null/undefined to disable persistence. */
  storageKey: string | null | undefined;
  /** True once async file/document content has loaded and is rendered inside the container. */
  ready?: boolean;
  /** True while the pane is visibly shown (false when hidden via display:none or collapsed drawer). */
  visible?: boolean;
}

const SCROLL_CANCEL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

const ASYNC_SETTLE_TIMEOUT_MS = 1200;

function isScrollContainerVisible(node: HTMLElement): boolean {
  if (!node.isConnected) return false;
  return node.clientHeight > 0 || node.clientWidth > 0;
}

/**
 * Captures and restores a scrollable container's (scrollTop, scrollLeft) across
 * conversation switches, preview open/close transitions, and hidden/visible tab
 * switches without triggering React re-renders during scroll.
 */
export function usePersistentScrollPosition<T extends HTMLElement = HTMLDivElement>({
  storageKey,
  ready = true,
  visible = true,
}: UsePersistentScrollPositionOptions): (node: T | null) => void {
  const [el, setEl] = useState<T | null>(null);
  const restoringRef = useRef<{ active: boolean; appliedTop: number; appliedLeft: number }>({
    active: false,
    appliedTop: 0,
    appliedLeft: 0,
  });
  const lastRestoredKeyRef = useRef<string | null>(null);
  const activeSaveStateRef = useRef<{ key: string | null; canSave: boolean }>({
    key: null,
    canSave: false,
  });
  activeSaveStateRef.current = {
    key: storageKey ?? null,
    canSave: Boolean(storageKey && ready && visible),
  };

  // Capture live scroll coordinates passively (0 React re-renders during scroll).
  useEffect(() => {
    if (!el || !storageKey || !ready || !visible) return;
    const onScroll = () => {
      if (!isScrollContainerVisible(el)) return;
      const top = el.scrollTop;
      const left = el.scrollLeft;
      if (restoringRef.current.active) {
        if (
          Math.abs(top - restoringRef.current.appliedTop) <= 2
          && Math.abs(left - restoringRef.current.appliedLeft) <= 2
        ) {
          return;
        }
        // User or external scroll diverged from our programmatic restore: yield immediately.
        restoringRef.current.active = false;
      }
      saveFileScrollPosition(storageKey, { scrollTop: top, scrollLeft: left });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
    };
  }, [el, storageKey, ready, visible]);

  // Snapshot final position if the DOM element unmounts directly while visible and ready.
  // Depends ONLY on `el` so switching `storageKey` on a reused DOM node never overwrites
  // the previous key with the new document's clamped scroll offset.
  useLayoutEffect(() => {
    if (!el) return;
    return () => {
      const state = activeSaveStateRef.current;
      if (
        state.key
        && state.canSave
        && !restoringRef.current.active
        && isScrollContainerVisible(el)
      ) {
        saveFileScrollPosition(state.key, {
          scrollTop: el.scrollTop,
          scrollLeft: el.scrollLeft,
        });
      }
    };
  }, [el]);

  // Restore saved offset before paint when mounted, hydrated, or re-shown after being hidden.
  useLayoutEffect(() => {
    if (!el || !storageKey || !ready || !visible) {
      restoringRef.current.active = false;
      return;
    }

    const saved = getFileScrollPosition(storageKey);
    const prevKey = lastRestoredKeyRef.current;
    lastRestoredKeyRef.current = storageKey;

    if (!saved || (saved.scrollTop <= 0 && saved.scrollLeft <= 0)) {
      restoringRef.current.active = false;
      if (prevKey !== null && prevKey !== storageKey && isScrollContainerVisible(el)) {
        el.scrollTop = 0;
        el.scrollLeft = 0;
      }
      return;
    }

    let cancelled = false;
    let rafId = 0;
    let timerId = 0;
    let settledFrames = 0;
    let observer: ResizeObserver | null = null;

    const stopRestore = () => {
      if (cancelled) return;
      cancelled = true;
      restoringRef.current.active = false;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (timerId) {
        window.clearTimeout(timerId);
        timerId = 0;
      }
      observer?.disconnect();
      observer = null;
    };

    const onUserIntent = (event: Event) => {
      if (event.type === "keydown") {
        if (!SCROLL_CANCEL_KEYS.has((event as KeyboardEvent).key)) return;
      }
      stopRestore();
    };

    const apply = () => {
      if (cancelled || !isScrollContainerVisible(el)) return;
      const clamped = clampScrollTarget(saved, {
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      });
      restoringRef.current = {
        active: true,
        appliedTop: clamped.targetTop,
        appliedLeft: clamped.targetLeft,
      };
      if (Math.abs(el.scrollTop - clamped.targetTop) > 0.5) {
        el.scrollTop = clamped.targetTop;
      }
      if (Math.abs(el.scrollLeft - clamped.targetLeft) > 0.5) {
        el.scrollLeft = clamped.targetLeft;
      }
      // Record actual browser-clamped position so the resulting scroll event matches cleanly.
      restoringRef.current.appliedTop = el.scrollTop;
      restoringRef.current.appliedLeft = el.scrollLeft;

      const reachedTop = clamped.topReachable && Math.abs(el.scrollTop - saved.scrollTop) <= 1.5;
      const reachedLeft = clamped.leftReachable && Math.abs(el.scrollLeft - saved.scrollLeft) <= 1.5;
      if (reachedTop && reachedLeft) {
        settledFrames += 1;
        if (settledFrames >= 2) {
          stopRestore();
          return;
        }
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          apply();
        });
      } else {
        settledFrames = 0;
      }
    };

    restoringRef.current = { active: true, appliedTop: el.scrollTop, appliedLeft: el.scrollLeft };
    el.addEventListener("wheel", onUserIntent, { passive: true });
    el.addEventListener("pointerdown", onUserIntent, { passive: true });
    el.addEventListener("touchstart", onUserIntent, { passive: true });
    el.addEventListener("keydown", onUserIntent, { passive: true });

    apply();

    if (!cancelled) {
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(() => {
          if (!cancelled && !rafId) {
            rafId = requestAnimationFrame(() => {
              rafId = 0;
              apply();
            });
          }
        });
        observer.observe(el);
        if (el.firstElementChild) observer.observe(el.firstElementChild);
      }
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          apply();
        });
      }
      timerId = window.setTimeout(stopRestore, ASYNC_SETTLE_TIMEOUT_MS);
    }

    return () => {
      stopRestore();
      el.removeEventListener("wheel", onUserIntent);
      el.removeEventListener("pointerdown", onUserIntent);
      el.removeEventListener("touchstart", onUserIntent);
      el.removeEventListener("keydown", onUserIntent);
    };
  }, [el, storageKey, ready, visible]);

  return setEl;
}
