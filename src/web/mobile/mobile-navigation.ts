import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { consumeServicesLink } from "../services-link.ts";
import type { MobileMePage } from "./MobileMeTab.tsx";
import type { MobileChatTarget } from "./MobilePartnersTab.tsx";
import type { MobileRootTab } from "./mobile-helpers.ts";

export type MobileTaskPicker = "partner" | "project";

type MobilePage =
  | { kind: "matter"; taskId: string }
  | { kind: "chat"; target: MobileChatTarget }
  | { kind: "new-task"; projectId?: string }
  | { kind: MobileMePage };

type MobilePageEntry = MobilePage & { key: string };

interface MobileLocation {
  accountId: string;
  tab: MobileRootTab;
  pages: MobilePageEntry[];
  picker: MobileTaskPicker | null;
  rootScrollY: number;
}

function initialLocation(accountId: string): MobileLocation {
  const location = window.history.state?.keylineMobile as MobileLocation | undefined;
  return location?.accountId === accountId
    ? location
    : { accountId, tab: "tasks", pages: [], picker: null, rootScrollY: 0 };
}

function writeLocation(location: MobileLocation, mode: "pushState" | "replaceState") {
  window.history[mode]({ ...window.history.state, keylineMobile: location }, "");
}

export function useMobileNavigation(accountId: string) {
  const [location, setLocation] = useState(() => initialLocation(accountId));
  const goingBack = useRef(false);

  useLayoutEffect(() => {
    if (!consumeServicesLink()) return;
    // Build the same history as opening Services from Me so swipe and browser back work.
    const me: MobileLocation = { accountId, tab: "me", pages: [], picker: null, rootScrollY: 0 };
    const next: MobileLocation = { ...me, pages: [{ kind: "services", key: crypto.randomUUID() }] };
    writeLocation(me, "replaceState");
    writeLocation(next, "pushState");
    setLocation(next);
  }, [accountId]);

  useEffect(() => {
    const previousRestoration = window.history.scrollRestoration;
    window.history.scrollRestoration = "manual";
    writeLocation(initialLocation(accountId), "replaceState");

    const onPop = () => {
      goingBack.current = false;
      setLocation(initialLocation(accountId));
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.history.scrollRestoration = previousRestoration;
    };
  }, [accountId]);

  const goBack = useCallback(() => {
    if (goingBack.current || initialLocation(accountId).pages.length === 0) return;
    goingBack.current = true;
    window.history.back();
  }, [accountId]);

  const pushPage = useCallback((page: MobilePage) => {
    if (goingBack.current) return;
    const current = initialLocation(accountId);
    const from = current.pages.length === 0 ? { ...current, rootScrollY: window.scrollY } : current;
    if (from !== current) writeLocation(from, "replaceState");

    const next = { ...from, pages: [...from.pages, { ...page, key: crypto.randomUUID() }], picker: null };
    writeLocation(next, "pushState");
    setLocation(next);
  }, [accountId]);

  const selectTab = useCallback((tab: MobileRootTab) => {
    const current = initialLocation(accountId);
    if (current.pages.length || current.tab === tab) return;
    const next = { ...current, tab, rootScrollY: 0 };
    writeLocation(next, "replaceState");
    setLocation(next);
  }, [accountId]);

  const openPicker = useCallback((picker: MobileTaskPicker) => {
    const current = initialLocation(accountId);
    if (goingBack.current || current.picker || current.pages.at(-1)?.kind !== "new-task") return;
    const next = { ...current, picker };
    writeLocation(next, "pushState");
    setLocation(next);
  }, [accountId]);

  const finishNewTask = useCallback((pageKey: string, taskId: string) => {
    const current = initialLocation(accountId);
    if (goingBack.current || current.pages.at(-1)?.key !== pageKey) return;
    if (!taskId) {
      goBack();
      return;
    }

    const page: MobilePageEntry = { kind: "matter", taskId, key: crypto.randomUUID() };
    const next = { ...current, pages: [...current.pages.slice(0, -1), page], picker: null };
    writeLocation(next, "replaceState");
    setLocation(next);
  }, [accountId, goBack]);

  useMobileEdgeBack(location.pages.length > 0, location.picker !== null, goBack);

  return { location, selectTab, pushPage, goBack, openPicker, finishNewTask };
}

function useMobileEdgeBack(enabled: boolean, pickerOpen: boolean, goBack: () => void) {
  useEffect(() => {
    if (!enabled) return;
    let start: { x: number; y: number; claimed: boolean } | null = null;

    const reset = () => { start = null; };
    const onStart = (event: TouchEvent) => {
      reset();
      const touch = event.touches[0];
      const target = event.target;
      if (
        event.touches.length !== 1
        || !touch
        || touch.clientX > 28
        || (target instanceof HTMLElement && target.closest("input, textarea, [contenteditable]"))
        || (document.documentElement.dataset.mobileSheetOpen === "true" && !pickerOpen)
      ) return;

      start = { x: touch.clientX, y: touch.clientY, claimed: false };
    };

    const onMove = (event: TouchEvent) => {
      if (!start) return;
      const touch = event.touches[0];
      if (event.touches.length !== 1 || !touch || !event.cancelable) {
        reset();
        return;
      }

      const dx = touch.clientX - start.x;
      const dy = Math.abs(touch.clientY - start.y);
      if (!start.claimed && (dx < -10 || dy > Math.max(12, dx))) {
        reset();
        return;
      }
      if (dx > 12 && dx > dy * 1.5) start.claimed = true;
      if (start.claimed) event.preventDefault();
    };

    const onEnd = (event: TouchEvent) => {
      const origin = start;
      reset();
      const touch = event.changedTouches[0];
      if (!origin?.claimed || !touch) return;
      const dx = touch.clientX - origin.x;
      const dy = Math.abs(touch.clientY - origin.y);
      if (dx >= 64 && dx > dy * 1.5) goBack();
    };

    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onEnd, { passive: true });
    document.addEventListener("touchcancel", reset);
    window.addEventListener("popstate", reset);
    return () => {
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", reset);
      window.removeEventListener("popstate", reset);
    };
  }, [enabled, goBack, pickerOpen]);
}
