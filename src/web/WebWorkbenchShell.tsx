import { lazy, Suspense, useSyncExternalStore } from "react";
import { WindowErrorBoundary } from "../app/WindowErrorBoundary";
import { NoticeProvider } from "../shared/FloatingNotice";
import { useI18n } from "../shared/i18n";
import { useMobileWebViewport } from "../shared/mobile-web";
import { cloudBridge } from "./cloud-bridge";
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
  const { tr } = useI18n();
  const snap = useSyncExternalStore(cloudBridge.subscribeState, cloudBridge.getSnapshot);
  const isMobileWeb = useMobileWebViewport();

  if (!snap.session) {
    return <WebAuthGate meta={snap.meta} kickedReason={snap.kickedReason} isMobileWeb={isMobileWeb} />;
  }

  return (
    <div className="kl-web-shell" data-shell-mode={isMobileWeb ? "mobile-pwa" : "desktop-web"}>
      <WindowErrorBoundary key={`${snap.session.user.id}:${isMobileWeb ? "m" : "d"}`} windowLabel="agent-workspace">
        <Suspense
          fallback={
            <div className="kl-web-loading-stage">
              <div className="kl-web-spinner" />
              <p>{tr("正在进入你的 Keyline 云工作空间…", "Loading your Keyline Cloud Workspace…")}</p>
            </div>
          }
        >
          <NoticeProvider>
            {isMobileWeb ? (
              <MobileWorkbenchApp key={snap.session.user.id} />
            ) : (
              <DesktopWebWorkbench userId={snap.session.user.id} />
            )}
          </NoticeProvider>
        </Suspense>
      </WindowErrorBoundary>
    </div>
  );
}
