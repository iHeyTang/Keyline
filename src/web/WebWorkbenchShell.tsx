import { lazy, Suspense, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { WindowErrorBoundary } from "../app/WindowErrorBoundary";
import { NoticeProvider } from "../shared/FloatingNotice";
import { WorkspaceLoading } from "../shared/WorkspaceLoading";
import { useMobileWebViewport } from "../shared/mobile-web";
import { cloudBridge } from "./cloud-bridge";
import { createMobileSession } from "./mobile/mobile-session";
import { bindMobileViewport } from "./mobile/visual-viewport";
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
  const mobileSession = useMemo(createMobileSession, [snap.session?.user.id, snap.session?.deviceId]);

  useLayoutEffect(() => {
    cloudBridge.setMobileViewer(isMobileWeb);
    if (isMobileWeb) return bindMobileViewport();
  }, [isMobileWeb]);

  if (!snap.session) {
    return <WebAuthGate meta={snap.meta} kickedReason={snap.kickedReason} isMobileWeb={isMobileWeb} />;
  }

  if (snap.workstationState === "loading") return <WorkspaceLoading />;
  // Local channels, drafts and cached tasks must never follow a change of host.
  const hostScope = snap.workstationState === "all" ? "__all__" : snap.workstation?.deviceId;
  const scope = JSON.stringify([snap.session.user.id, isMobileWeb, hostScope]);
  return (
    <div className="kl-web-shell" data-shell-mode={isMobileWeb ? "mobile-pwa" : "desktop-web"}>
      <WindowErrorBoundary key={scope} windowLabel="agent-workspace">
        <Suspense fallback={<WorkspaceLoading />}>
          <NoticeProvider>
            {isMobileWeb ? (
              <MobileWorkbenchApp session={mobileSession} />
            ) : (
              <DesktopWebWorkbench userId={snap.session.user.id} snapshot={snap} />
            )}
          </NoticeProvider>
        </Suspense>
      </WindowErrorBoundary>
    </div>
  );
}
