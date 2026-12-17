import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { WindowErrorBoundary } from "../app/WindowErrorBoundary";
import { useI18n } from "../shared/i18n";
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
 * - On Mobile PWA (<= 840px), provides a clean floating sidebar drawer trigger without adding chrome.
 */
export function WebWorkbenchShell() {
  const { tr } = useI18n();
  const snap = useSyncExternalStore(cloudBridge.subscribeState, cloudBridge.getSnapshot);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.webNavOpen = mobileNavOpen ? "true" : "false";
    return () => {
      delete document.documentElement.dataset.webNavOpen;
    };
  }, [mobileNavOpen]);

  if (!snap.session) {
    return <WebAuthGate meta={snap.meta} kickedReason={snap.kickedReason} />;
  }

  return (
    <div
      className="kl-web-shell"
      onClickCapture={(ev) => {
        if (!mobileNavOpen) return;
        const target = ev.target as HTMLElement | null;
        if (!target) return;
        if (target.closest(".pp-sidebar button, .pp-sidebar a")) {
          window.setTimeout(() => setMobileNavOpen(false), 60);
        }
      }}
    >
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
      </button>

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
