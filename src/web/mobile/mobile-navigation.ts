import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { consumeServicesLink, consumeTeamInvite } from "../services-link.ts";
import type { MobileChatTarget } from "./MobilePartnersTab.tsx";
import { normalizeMobileRootTab, type MobileRootTab } from "./mobile-helpers.ts";
import type { MatterAttentionTarget } from "../../shared/matter-attention.ts";

export type MobileTaskPicker = "partner" | "project" | "device" | "runtime";

export type MobileMePage =
  | { kind: "appearance" | "devices" }
  | { kind: "teams"; teamId?: string }
  | { kind: "services"; target?: "personal-files" };

export function personalFilesPage(capabilities?: readonly string[]) {
  return capabilities?.includes("personal_sharing.v1")
    ? { kind: "services", target: "personal-files" } as const
    : undefined;
}

export type MobilePage =
  | MobileMePage
  | { kind: "matter"; taskId: string; deviceId?: string; target?: MatterAttentionTarget }
  | { kind: "external-channels" }
  | { kind: "chat"; target: MobileChatTarget }
  | { kind: "new-task"; projectId?: string; ownerAgentId?: string; deviceId?: string };

type MobilePageEntry = MobilePage & { key: string };

interface MobileLocation {
  accountId: string;
  tab: MobileRootTab;
  pages: MobilePageEntry[];
  picker: MobileTaskPicker | null;
  partnerChooser?: boolean;
  rootScrollY: number;
}

function initialLocation(accountId: string, fallbackTab: MobileRootTab = "tasks"): MobileLocation {
  const normalizedFallback = normalizeMobileRootTab(fallbackTab);
  const location = window.history.state?.keylineMobile as (Omit<MobileLocation, "tab"> & { tab?: unknown }) | undefined;
  if (location?.accountId !== accountId || !Array.isArray(location.pages)) {
    return { accountId, tab: normalizedFallback, pages: [], picker: null, rootScrollY: 0 };
  }
  const tab = normalizeMobileRootTab(location.tab, normalizedFallback);
  // Old history can contain a team-only plan page or a link to its former plan tab.
  // Restore the regular membership view instead of substituting a personal purchase page.
  const pages = location.pages.map(page => {
    if (page.kind === "services" && "teamId" in page && typeof page.teamId === "string") {
      return { kind: "teams" as const, key: page.key, teamId: page.teamId };
    }
    if (page.kind === "teams" && "initialTab" in page) {
      return { kind: "teams" as const, key: page.key, teamId: page.teamId };
    }
    return page;
  });
  return { ...location, tab, pages };
}

function writeLocation(location: MobileLocation, mode: "pushState" | "replaceState") {
  window.history[mode]({ ...window.history.state, keylineMobile: location }, "");
}

export function useMobileNavigation(accountId: string, fallbackTab: MobileRootTab) {
  const [location, setLocation] = useState(() => initialLocation(accountId, fallbackTab));
  // Keep invite codes out of browser history and discard them on back/forward.
  const [teamInvite, setTeamInvite] = useState("");
  const goingBack = useRef(false);

  useLayoutEffect(() => {
    if (!accountId) return;
    const code = consumeTeamInvite();
    const services = consumeServicesLink();
    if (!code && !services) return;
    setTeamInvite(code);
    // Recreate navigation from Me so swipe and browser back work on a deep link.
    const me: MobileLocation = { accountId, tab: "me", pages: [], picker: null, rootScrollY: 0 };
    const next: MobileLocation = { ...me, pages: [{ kind: code ? "teams" : "services", key: crypto.randomUUID() }] };
    writeLocation(me, "replaceState");
    writeLocation(next, "pushState");
    setLocation(next);
  }, [accountId]);

  useEffect(() => {
    const previousRestoration = window.history.scrollRestoration;
    window.history.scrollRestoration = "manual";
    writeLocation(initialLocation(accountId, fallbackTab), "replaceState");

    const onPop = () => {
      goingBack.current = false;
      setTeamInvite("");
      setLocation(initialLocation(accountId));
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.history.scrollRestoration = previousRestoration;
    };
  }, [accountId]);

  const goBack = useCallback(() => {
    const current = initialLocation(accountId);
    if (goingBack.current || (!current.pages.length && !current.partnerChooser)) return;
    goingBack.current = true;
    window.history.back();
  }, [accountId]);

  const pushPage = useCallback((page: MobilePage) => {
    if (goingBack.current) return;
    const current = initialLocation(accountId);
    if (current.partnerChooser) return;
    const from = current.pages.length === 0 ? { ...current, rootScrollY: window.scrollY } : current;
    if (from !== current) writeLocation(from, "replaceState");

    const next = { ...from, pages: [...from.pages, { ...page, key: crypto.randomUUID() }], picker: null };
    writeLocation(next, "pushState");
    setLocation(next);
  }, [accountId]);

  const selectTeam = useCallback((teamId: string) => {
    const current = initialLocation(accountId);
    const page = current.pages.at(-1);
    if (goingBack.current || page?.kind !== "teams") return;
    if (!teamId) {
      goBack();
      return;
    }
    // Keep the list as a separate history entry when opening a team.
    const next = { ...current, pages: [...current.pages.slice(0, -1), { ...page, teamId }] };
    writeLocation(next, page.teamId ? "replaceState" : "pushState");
    setLocation(next);
  }, [accountId, goBack]);

  const selectTab = useCallback((tab: MobileRootTab) => {
    const nextTab = normalizeMobileRootTab(tab);
    const current = initialLocation(accountId);
    if (current.pages.length || current.partnerChooser || current.tab === nextTab) return;
    const next = { ...current, tab: nextTab, rootScrollY: 0 };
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

  const openPartnerChooser = useCallback(() => {
    const current = initialLocation(accountId);
    if (goingBack.current || current.tab !== "partners" || current.pages.length || current.partnerChooser) return;
    const next = { ...current, partnerChooser: true };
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

  const dismissibleSheet = location.picker !== null || Boolean(location.partnerChooser);
  useMobileEdgeBack(location.pages.length > 0 || dismissibleSheet, dismissibleSheet, goBack);

  return {
    location, selectTab, pushPage, goBack, openPicker, openPartnerChooser, finishNewTask,
    selectTeam, teamInvite, clearTeamInvite: () => setTeamInvite(""),
  };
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
        || document.querySelector("dialog[open]")
        || (target instanceof Element && target.closest("input, textarea, [contenteditable], .a2ui-table-scroll, .a2ui-markdown-table, .m-md-table-wrap, .m-md-code-card pre"))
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
