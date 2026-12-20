import { lazy, Suspense, useSyncExternalStore } from "react";
import { WindowErrorBoundary } from "../app/WindowErrorBoundary";
import { NoticeProvider } from "../shared/FloatingNotice";
import { WorkspaceLoading } from "../shared/WorkspaceLoading";
import { useMobileWebViewport } from "../shared/mobile-web";
import { cloudBridge } from "./cloud-bridge";
import { WorkstationBar } from "./WorkstationBar";
import { WebAuthGate } from "./WebAuthGate";

const DesktopWebWorkbench = lazy(() =>
  import("./DesktopWebWorkbench").then(({ DesktopWebWorkbench }) => ({
    default: DesktopWebWorkbench,
  })),
);

const MobileWorkbenchApp = lazy(() =>
  import("./mobile/MobileWorkbenchApp").then(({ MobileWorkbenchApp }) => ({
    default: MobileWorkbenchApp,
  })),
);

/**
 * Adaptive Keyline Cloud Workbench host shell.
 * - Desktop browsers (> 840px): lazy-loads the 1:1 full Desktop Keyline Workbench.
 * - Mobile / PWA (<= 840px): lazy-loads the dedicated pure mobile-first PWA app
 *   with zero desktop layout CSS or heavy desktop bundle overhead.
 */
export function WebWorkbenchShell() {
  const snap = useSyncExternalStore(cloudBridge.subscribeState, cloudBridge.getSnapshot);
  const isMobileWeb = useMobileWebViewport();

  if (!snap.session) {
    return <WebAuthGate meta={snap.meta} kickedReason={snap.kickedReason} isMobileWeb={isMobileWeb} />;
  }

  if (snap.workstationState === "loading") return <WorkspaceLoading />;
  // Local channels, drafts and cached tasks must never follow a change of host.
  const scope = JSON.stringify([snap.session.user.id, isMobileWeb, snap.workstation?.deviceId]);
  return (
    <div className="kl-web-shell" data-shell-mode={isMobileWeb ? "mobile-pwa" : "desktop-web"}>
      <WindowErrorBoundary key={scope} windowLabel="agent-workspace">
        <Suspense fallback={<WorkspaceLoading />}>
          <NoticeProvider>
            {isMobileWeb ? (
              <MobileWorkbenchApp />
            ) : (
              <>
                <WorkstationBar snapshot={snap} />
                <DesktopWebWorkbench userId={snap.session.user.id} deviceId={snap.workstation?.deviceId} />
              </>
            )}
          </NoticeProvider>
        </Suspense>
      </WindowErrorBoundary>
    </div>
  );
}
