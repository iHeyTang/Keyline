import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { windowsWorkspaceLayout } from "./pane-layout";
import { shouldCloseMobileNavOnClick } from "../shared/mobile-web";

function isWindowsWorkspace() {
  return typeof document !== "undefined"
    && document.documentElement?.dataset?.desktopPlatform === "windows"
    && document.documentElement.dataset.window === "agent-workspace";
}

function subscribe(resize: () => void) {
  if (!isWindowsWorkspace()) return () => {};
  window.addEventListener("resize", resize);
  return () => window.removeEventListener("resize", resize);
}

function snapshot() {
  return isWindowsWorkspace() ? windowsWorkspaceLayout(window.innerWidth) : undefined;
}

export function useWindowsWorkspaceLayout() {
  return useSyncExternalStore(subscribe, snapshot, () => undefined);
}

export function useWindowsCategories(page: unknown) {
  const single = useWindowsWorkspaceLayout() === "single";
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [page, single]);
  useEffect(() => {
    if (!single || !open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      if (!document.querySelector('[aria-modal="true"]')) setOpen(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [single, open]);
  return { single, open: single && open, toggle: () => setOpen(!open), close: () => setOpen(false) };
}

export function useWindowsNavigation(section: string) {
  const layout = useWindowsWorkspaceLayout();
  const compact = layout === "compact" || layout === "single";
  const [expanded, setExpanded] = useState(false);
  const open = compact && expanded;
  const sidebar = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => setExpanded(false), [section, compact]);
  useEffect(() => {
    if (!open) return;
    const nav = sidebar.current;
    const toggle = trigger.current;
    nav?.querySelector<HTMLElement>('[aria-current="page"], button:not(:disabled)')?.focus({ preventScroll: true });
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (nav?.querySelector('[aria-expanded="true"][aria-haspopup], [role="menu"]')) return;
      setExpanded(false);
      requestAnimationFrame(() => toggle?.focus());
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [open]);

  return {
    layout,
    compact,
    open,
    setExpanded,
    trigger,
    sidebarProps: compact ? {
      id: "windows-primary-nav",
      ref: sidebar,
      role: open ? "dialog" : undefined,
      "aria-modal": open || undefined,
      hidden: !open,
      onClick: (event: React.MouseEvent<HTMLElement>) => {
        if (shouldCloseMobileNavOnClick(event.target as HTMLElement)) setExpanded(false);
      },
    } : {},
  };
}
