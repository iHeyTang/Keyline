import { useEffect, useState } from "react";

export const MOBILE_WEB_BREAKPOINT_PX = 840;
export const MOBILE_WEB_MEDIA_QUERY = `(max-width: ${MOBILE_WEB_BREAKPOINT_PX}px)`;
export const MOBILE_NAV_OPEN_EVENT = "keyline:mobile-nav-open";
export const MOBILE_LIST_RAIL_OPEN_EVENT = "keyline:mobile-list-rail-open";

export function isWebShellDocument(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement?.dataset?.webShell === "true";
}

export function isMobileWebViewport(): boolean {
  if (!isWebShellDocument() || typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    return window.matchMedia(MOBILE_WEB_MEDIA_QUERY).matches;
  }
  return window.innerWidth <= MOBILE_WEB_BREAKPOINT_PX;
}

export function useMobileWebViewport(): boolean {
  const [mobile, setMobile] = useState<boolean>(() => isMobileWebViewport());

  useEffect(() => {
    if (!isWebShellDocument() || typeof window === "undefined") return;
    const sync = () => setMobile(isMobileWebViewport());
    sync();
    if (typeof window.matchMedia === "function") {
      const mql = window.matchMedia(MOBILE_WEB_MEDIA_QUERY);
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", sync);
        return () => mql.removeEventListener("change", sync);
      }
      mql.addListener(sync);
      return () => mql.removeListener(sync);
    }
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);

  return mobile;
}

/**
 * Determines whether a click target inside the mobile web shell should close
 * the primary navigation sidebar drawer. Keeps the drawer open for in-drawer
 * toggles (Org Switcher trigger, Account Dock popover trigger, Archived toggle).
 */
export function shouldCloseMobileNavOnClick(target: HTMLElement | null): boolean {
  if (!target) return false;
  if (target.closest("[data-mobile-nav-close='true']")) return true;
  if (target.closest(".pp-org-popover button")) return true;
  if (!target.closest(".pp-sidebar")) return false;
  const interactive = target.closest<HTMLElement>("button, a");
  if (!interactive) return false;
  if (
    interactive.closest(
      ".pp-org-switcher-btn, .pp-account-dock, .pp-sidebar-archived-toggle, .pp-update-strip",
    )
    || interactive.hasAttribute("aria-haspopup")
    || interactive.hasAttribute("aria-expanded")
  ) {
    return false;
  }
  return Boolean(
    interactive.closest(
      ".pp-nav-item, .pp-sidebar-new-task-btn, .pp-foot-util-btn, .pp-sidebar-project-empty, .pp-project-nav-edit, .pp-sidebar-section-add",
    ),
  );
}

/**
 * Determines whether a click target inside a mobile secondary list drawer
 * (`DeskListSidebar`) represents selecting an item and should auto-close the drawer.
 */
export function shouldCloseMobileListRailOnClick(target: HTMLElement | null): boolean {
  if (!target) return false;
  if (target.closest("[data-mobile-keep-open='true']")) return false;
  if (
    target.closest(
      "input, textarea, select, .pp-chat-search, .pp-rail-section-head, .pp-inbox-segment, .pp-conv-archive-btn, .pp-rail-item-menu-btn, [aria-haspopup], [aria-expanded]",
    )
  ) {
    return false;
  }
  return Boolean(
    target.closest(
      ".pp-rail-item, .pp-conv-row, .pp-ext-rail-item, .pp-project-rail-row, .pp-rail-matter-btn, .pp-inbox-item",
    ),
  );
}
