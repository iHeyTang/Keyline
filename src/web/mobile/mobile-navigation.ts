import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { webRandomUuid } from "../random-uuid.ts";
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

export type MobileMatterView = "thread" | "overview" | "deliverables";

export type MobilePage =
  | MobileMePage
  | { kind: "matter"; taskId: string; deviceId?: string; target?: MatterAttentionTarget; view?: MobileMatterView }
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
  depth?: number;
}

function normalizeMatterView(view: unknown): MobileMatterView {
  return view === "overview" || view === "deliverables" ? view : "thread";
}

export function formatMobileLocationHash(location: Pick<MobileLocation, "tab" | "pages">): string {
  const top = location.pages.at(-1);
  if (!top) return `#/${location.tab}`;
  const withDevice = (base: string, deviceId?: string) => deviceId ? `${base}?device=${encodeURIComponent(deviceId)}` : base;
  switch (top.kind) {
    case "matter": {
      const base = `#/tasks/${encodeURIComponent(top.taskId)}`;
      const view = normalizeMatterView(top.view);
      return withDevice(view === "thread" ? base : `${base}/${view}`, top.deviceId);
    }
    case "external-channels":
      return "#/external";
    case "chat":
      return withDevice(`#/chat/${encodeURIComponent(top.target.channelId)}`, top.target.deviceId);
    case "new-task":
      return "#/new-task";
    case "appearance":
      return "#/me/appearance";
    case "devices":
      return "#/me/devices";
    case "teams":
      return top.teamId ? `#/me/teams/${encodeURIComponent(top.teamId)}` : "#/me/teams";
    case "services":
      return top.target === "personal-files" ? "#/me/services/personal-files" : "#/me/services";
  }
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parseMobileLocationHash(
  hash: string,
  accountId: string,
  fallbackTab: MobileRootTab = "tasks",
): MobileLocation | null {
  const [path, query] = hash.split("?", 2);
  const cleaned = path.replace(/^#\/?/, "").replace(/\/+$/, "");
  const deviceId = new URLSearchParams(query).get("device") || undefined;
  if (!cleaned) return null;
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  const [head, second, third] = parts;
  if (head === "tasks") {
    if (!second) {
      return { accountId, tab: "tasks", pages: [], picker: null, rootScrollY: 0, depth: 0 };
    }
    const taskId = decodeSegment(second);
    const view = third === "overview" || third === "deliverables" ? third : undefined;
    return {
      accountId,
      tab: "tasks",
      pages: [{ kind: "matter", taskId, ...(deviceId ? { deviceId } : {}), ...(view ? { view } : {}), key: webRandomUuid() }],
      picker: null,
      rootScrollY: 0,
      depth: view ? 2 : 1,
    };
  }
  if (head === "partners") {
    return { accountId, tab: "partners", pages: [], picker: null, rootScrollY: 0, depth: 0 };
  }
  if (head === "external") {
    return {
      accountId,
      tab: "tasks",
      pages: [{ kind: "external-channels", key: webRandomUuid() }],
      picker: null,
      rootScrollY: 0,
      depth: 1,
    };
  }
  if (head === "new-task") {
    return {
      accountId,
      tab: "tasks",
      pages: [{ kind: "new-task", key: webRandomUuid() }],
      picker: null,
      rootScrollY: 0,
      depth: 1,
    };
  }
  if (head === "me") {
    if (!second) {
      return { accountId, tab: "me", pages: [], picker: null, rootScrollY: 0, depth: 0 };
    }
    if (second === "appearance" || second === "devices") {
      return {
        accountId,
        tab: "me",
        pages: [{ kind: second, key: webRandomUuid() }],
        picker: null,
        rootScrollY: 0,
        depth: 1,
      };
    }
    if (second === "teams") {
      const teamId = third ? decodeSegment(third) : undefined;
      return {
        accountId,
        tab: "me",
        pages: [{ kind: "teams", ...(teamId ? { teamId } : {}), key: webRandomUuid() }],
        picker: null,
        rootScrollY: 0,
        depth: teamId ? 2 : 1,
      };
    }
    if (second === "services") {
      const target = third === "personal-files" ? "personal-files" as const : undefined;
      return {
        accountId,
        tab: "me",
        pages: [{ kind: "services", ...(target ? { target } : {}), key: webRandomUuid() }],
        picker: null,
        rootScrollY: 0,
        depth: 1,
      };
    }
  }
  if (head === "chat") {
    if (second && deviceId) {
      return {
        accountId, tab: "partners", picker: null, rootScrollY: 0, depth: 1,
        pages: [{ kind: "chat", target: { channelId: decodeSegment(second), title: "", deviceId }, key: webRandomUuid() }],
      };
    }
    return { accountId, tab: "partners", pages: [], picker: null, rootScrollY: 0, depth: 0 };
  }
  return { accountId, tab: normalizeMobileRootTab(fallbackTab), pages: [], picker: null, rootScrollY: 0, depth: 0 };
}

function buildHistoryUrl(location: MobileLocation): string | undefined {
  if (typeof window === "undefined" || !window.location) return undefined;
  const pathname = window.location.pathname ?? "";
  const search = window.location.search ?? "";
  return `${pathname}${search}${formatMobileLocationHash(location)}`;
}

function initialLocation(accountId: string, fallbackTab: MobileRootTab = "tasks"): MobileLocation {
  const normalizedFallback = normalizeMobileRootTab(fallbackTab);
  const rawState = window.history.state?.keylineMobile as (Omit<MobileLocation, "tab"> & { tab?: unknown }) | undefined;
  if (!rawState) {
    const hash = typeof window !== "undefined" ? window.location?.hash ?? "" : "";
    const fromHash = hash ? parseMobileLocationHash(hash, accountId, normalizedFallback) : null;
    if (fromHash) return fromHash;
    return { accountId, tab: normalizedFallback, pages: [], picker: null, rootScrollY: 0, depth: 0 };
  }
  if (rawState.accountId !== accountId || !Array.isArray(rawState.pages)) {
    return { accountId, tab: normalizedFallback, pages: [], picker: null, rootScrollY: 0, depth: 0 };
  }
  const tab = normalizeMobileRootTab(rawState.tab, normalizedFallback);
  // Old history can contain a team-only plan page or a link to its former plan tab.
  // Restore the regular membership view instead of substituting a personal purchase page.
  const pages = rawState.pages.map(page => {
    if (page.kind === "services" && "teamId" in page && typeof page.teamId === "string") {
      return { kind: "teams" as const, key: page.key, teamId: page.teamId };
    }
    if (page.kind === "teams" && "initialTab" in page) {
      return { kind: "teams" as const, key: page.key, teamId: page.teamId };
    }
    return page;
  });
  return { ...rawState, tab, pages };
}

function writeLocation(location: MobileLocation, mode: "pushState" | "replaceState") {
  const nextState = { ...window.history.state, keylineMobile: location };
  const url = buildHistoryUrl(location);
  if (url !== undefined) {
    window.history[mode](nextState, "", url);
  } else {
    window.history[mode](nextState, "");
  }
}

function buildSeedTrail(location: MobileLocation): MobileLocation[] {
  const root: MobileLocation = {
    accountId: location.accountId,
    tab: location.tab,
    pages: [],
    picker: null,
    rootScrollY: location.rootScrollY,
    depth: 0,
  };
  if (location.pages.length === 0) return [root];
  const trail: MobileLocation[] = [root];
  let depth = 0;
  location.pages.forEach((page, index) => {
    const prefix = location.pages.slice(0, index);
    if (page.kind === "matter" && page.view && page.view !== "thread") {
      const baseMatter: MobilePageEntry = { ...page, view: undefined };
      depth += 1;
      trail.push({ ...root, pages: [...prefix, baseMatter], depth });
    } else if (page.kind === "teams" && page.teamId) {
      const baseTeams: MobilePageEntry = { ...page, teamId: undefined };
      depth += 1;
      trail.push({ ...root, pages: [...prefix, baseTeams], depth });
    }
    depth += 1;
    trail.push({
      ...root,
      pages: [...prefix, page],
      picker: index === location.pages.length - 1 ? location.picker : null,
      depth,
    });
  });
  return trail;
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
    const me: MobileLocation = { accountId, tab: "me", pages: [], picker: null, rootScrollY: 0, depth: 0 };
    const next: MobileLocation = { ...me, pages: [{ kind: code ? "teams" : "services", key: webRandomUuid() }], depth: 1 };
    writeLocation(me, "replaceState");
    writeLocation(next, "pushState");
    setLocation(next);
  }, [accountId]);

  useEffect(() => {
    const previousRestoration = window.history.scrollRestoration;
    window.history.scrollRestoration = "manual";
    const resolved = initialLocation(accountId, fallbackTab);
    const hasHistoryAnchor = typeof window.history.state?.keylineMobile?.depth === "number"
      && window.history.state.keylineMobile.accountId === accountId;
    if (resolved.pages.length > 0 && !hasHistoryAnchor) {
      // Seed parent breadcrumb entries (e.g. #/tasks -> #/tasks/<id>) so browser back
      // steps up to the task list instead of exiting /app/.
      const trail = buildSeedTrail(resolved);
      writeLocation(trail[0], "replaceState");
      for (let i = 1; i < trail.length; i += 1) {
        writeLocation(trail[i], "pushState");
      }
      setLocation(trail[trail.length - 1]);
    } else {
      const normalized: MobileLocation = {
        ...resolved,
        depth: typeof resolved.depth === "number" ? resolved.depth : resolved.pages.length,
      };
      writeLocation(normalized, "replaceState");
      setLocation(normalized);
    }

    const onPop = () => {
      goingBack.current = false;
      setTeamInvite("");
      setLocation(initialLocation(accountId, fallbackTab));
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
    if (typeof current.depth === "number" && current.depth <= 0) {
      // Guard against popping out of /app/ if browser history lacks a parent anchor.
      const top = current.pages.at(-1);
      const fallback: MobileLocation = top?.kind === "matter" && top.view && top.view !== "thread"
        ? { ...current, pages: [...current.pages.slice(0, -1), { ...top, view: undefined }], depth: 0 }
        : { ...current, pages: current.pages.slice(0, -1), picker: null, partnerChooser: false, depth: 0 };
      writeLocation(fallback, "replaceState");
      setLocation(fallback);
      return;
    }
    goingBack.current = true;
    window.history.back();
  }, [accountId]);

  const pushPage = useCallback((page: MobilePage) => {
    if (goingBack.current) return;
    const current = initialLocation(accountId);
    if (current.partnerChooser) return;
    const currentDepth = typeof current.depth === "number" ? current.depth : current.pages.length;
    const from = current.pages.length === 0 ? { ...current, rootScrollY: window.scrollY, depth: currentDepth } : { ...current, depth: currentDepth };
    if (from !== current) writeLocation(from, "replaceState");

    const next: MobileLocation = {
      ...from,
      pages: [...from.pages, { ...page, key: webRandomUuid() }],
      picker: null,
      depth: currentDepth + 1,
    };
    writeLocation(next, "pushState");
    setLocation(next);
  }, [accountId]);

  const setMatterView = useCallback((view: MobileMatterView) => {
    if (goingBack.current) return;
    const current = initialLocation(accountId);
    const page = current.pages.at(-1);
    if (page?.kind !== "matter") return;
    const prevView = normalizeMatterView(page.view);
    if (prevView === view) return;
    const currentDepth = typeof current.depth === "number" ? current.depth : current.pages.length;
    const nextPage: MobilePageEntry = view === "thread"
      ? { ...page, view: undefined }
      : { ...page, view };
    const shouldPush = prevView === "thread" && view !== "thread";
    const next: MobileLocation = {
      ...current,
      pages: [...current.pages.slice(0, -1), nextPage],
      depth: shouldPush ? currentDepth + 1 : currentDepth,
    };
    writeLocation(next, shouldPush ? "pushState" : "replaceState");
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
    const currentDepth = typeof current.depth === "number" ? current.depth : current.pages.length;
    const shouldPush = !page.teamId;
    const next: MobileLocation = {
      ...current,
      pages: [...current.pages.slice(0, -1), { ...page, teamId }],
      depth: shouldPush ? currentDepth + 1 : currentDepth,
    };
    writeLocation(next, shouldPush ? "pushState" : "replaceState");
    setLocation(next);
  }, [accountId, goBack]);

  const selectTab = useCallback((tab: MobileRootTab) => {
    const nextTab = normalizeMobileRootTab(tab);
    const current = initialLocation(accountId);
    if (current.pages.length || current.partnerChooser || current.tab === nextTab) return;
    const next: MobileLocation = { ...current, tab: nextTab, rootScrollY: 0, depth: current.depth ?? 0 };
    writeLocation(next, "replaceState");
    setLocation(next);
  }, [accountId]);

  const openPicker = useCallback((picker: MobileTaskPicker) => {
    const current = initialLocation(accountId);
    if (goingBack.current || current.picker || current.pages.at(-1)?.kind !== "new-task") return;
    const currentDepth = typeof current.depth === "number" ? current.depth : current.pages.length;
    const next: MobileLocation = { ...current, picker, depth: currentDepth + 1 };
    writeLocation(next, "pushState");
    setLocation(next);
  }, [accountId]);

  const openPartnerChooser = useCallback(() => {
    const current = initialLocation(accountId);
    if (goingBack.current || current.tab !== "partners" || current.pages.length || current.partnerChooser) return;
    const currentDepth = typeof current.depth === "number" ? current.depth : current.pages.length;
    const next: MobileLocation = { ...current, partnerChooser: true, depth: currentDepth + 1 };
    writeLocation(next, "pushState");
    setLocation(next);
  }, [accountId]);

  const finishNewTask = useCallback((pageKey: string, taskId: string, deviceId?: string) => {
    const current = initialLocation(accountId);
    if (goingBack.current || current.pages.at(-1)?.key !== pageKey) return;
    if (!taskId) {
      goBack();
      return;
    }

    const page: MobilePageEntry = { kind: "matter", taskId, deviceId, key: webRandomUuid() };
    const next: MobileLocation = {
      ...current,
      pages: [...current.pages.slice(0, -1), page],
      picker: null,
      depth: current.depth ?? current.pages.length,
    };
    writeLocation(next, "replaceState");
    setLocation(next);
  }, [accountId, goBack]);

  const dismissibleSheet = location.picker !== null || Boolean(location.partnerChooser);
  useMobileEdgeBack(location.pages.length > 0 || dismissibleSheet, dismissibleSheet, goBack);

  return {
    location, selectTab, pushPage, goBack, openPicker, openPartnerChooser, finishNewTask,
    selectTeam, setMatterView, teamInvite, clearTeamInvite: () => setTeamInvite(""),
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
