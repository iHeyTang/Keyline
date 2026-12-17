import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { WindowErrorBoundary } from "../app/WindowErrorBoundary";
import { useI18n } from "../shared/i18n";
import {
  MOBILE_LIST_RAIL_OPEN_EVENT,
  MOBILE_NAV_OPEN_EVENT,
  shouldCloseMobileNavOnClick,
  useMobileWebViewport,
} from "../shared/mobile-web";
import { cloudBridge } from "./cloud-bridge";
import { WebAuthGate } from "./WebAuthGate";

const AgentWorkspaceWindow = lazy(() =>
  import("../panels/AgentWorkspaceWindow").then(({ AgentWorkspaceWindow }) => ({
    default: AgentWorkspaceWindow,
  })),
);

/**
 * Pure 1:1 Keyline Cloud Workbench host shell.
 * - Zero artificial "pick a laptop mirror" top bar: renders the real unified account workspace
 *   edge-to-edge on desktop (even when all desktop computers are offline/asleep).
 * - On Mobile PWA (<= 840px), provides an aligned header drawer trigger, full-height
 *   primary sidebar drawer, and coordinated secondary overlay drawers.
 */
export function WebWorkbenchShell() {
  const { tr } = useI18n();
  const snap = useSyncExternalStore(cloudBridge.subscribeState, cloudBridge.getSnapshot);
  const isMobileWeb = useMobileWebViewport();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [hasSidebar, setHasSidebar] = useState(true);
  const shellRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.documentElement.dataset.webNavOpen = mobileNavOpen ? "true" : "false";
    if (mobileNavOpen) {
      window.dispatchEvent(new CustomEvent(MOBILE_NAV_OPEN_EVENT));
    }
    return () => {
      delete document.documentElement.dataset.webNavOpen;
    };
  }, [mobileNavOpen]);

  useEffect(() => {
    document.documentElement.dataset.webHasSidebar = hasSidebar ? "true" : "false";
    return () => {
      delete document.documentElement.dataset.webHasSidebar;
    };
  }, [hasSidebar]);

  useEffect(() => {
    if (!isMobileWeb && mobileNavOpen) {
      setMobileNavOpen(false);
    }
  }, [isMobileWeb, mobileNavOpen]);

  useEffect(() => {
    const onListRailOpen = () => setMobileNavOpen(false);
    window.addEventListener(MOBILE_LIST_RAIL_OPEN_EVENT, onListRailOpen);
    return () => window.removeEventListener(MOBILE_LIST_RAIL_OPEN_EVENT, onListRailOpen);
  }, []);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileNavOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileNavOpen]);

  useEffect(() => {
    const root = shellRef.current;
    if (!root || typeof MutationObserver === "undefined") return;
    const syncHasSidebar = () => {
      const present = Boolean(root.querySelector(".pp-desk:not([data-full-bleed='true']) .pp-sidebar"));
      setHasSidebar(present);
      if (!present) setMobileNavOpen(false);
    };
    syncHasSidebar();
    const observer = new MutationObserver(syncHasSidebar);
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-full-bleed"] });
    return () => observer.disconnect();
  }, [snap.session?.user.id]);

  if (!snap.session) {
    return <WebAuthGate meta={snap.meta} kickedReason={snap.kickedReason} />;
  }

  const pendingApprovalCount = snap.pendingApprovals.length;

  return (
    <div
      ref={shellRef}
      className="kl-web-shell"
      onClickCapture={(ev) => {
        if (!mobileNavOpen) return;
        const target = ev.target as HTMLElement | null;
        if (shouldCloseMobileNavOnClick(target)) {
          window.setTimeout(() => setMobileNavOpen(false), 60);
        }
      }}
    >
      {hasSidebar && (
        <button
          type="button"
          className="kl-web-mobile-fab"
          aria-label={mobileNavOpen ? tr("关闭侧边栏", "Close sidebar") : tr("展开侧边栏", "Open sidebar")}
          aria-expanded={mobileNavOpen}
          onClick={() => {
            if (!mobileNavOpen && !document.querySelector(".pp-sidebar")) return;
            setMobileNavOpen((prev) => !prev);
          }}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M2.5 4h11M2.5 8h11M2.5 12h11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          {pendingApprovalCount > 0 && (
            <span
              className="kl-web-mobile-fab-dot"
              aria-label={tr("{count} 项待审批", "{count} pending approvals", { count: pendingApprovalCount })}
            />
          )}
        </button>
      )}

      {mobileNavOpen && (
        <div
          className="kl-web-mobile-backdrop"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}

      <WindowErrorBoundary key={snap.session.user.id} windowLabel="agent-workspace">
        <Suspense
          fallback={
            <div className="kl-web-loading-stage">
              <div className="kl-web-spinner" />
              <p>{tr("正在进入你的 Keyline 云工作空间…", "Loading your Keyline Cloud Workspace…")}</p>
            </div>
          }
        >
          <AgentWorkspaceWindow key={snap.session.user.id} />
        </Suspense>
      </WindowErrorBoundary>
    </div>
  );
}
