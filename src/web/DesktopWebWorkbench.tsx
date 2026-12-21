import { useLayoutEffect, useState } from "react";
import { cloudBridge, type CloudBridgeSnapshot } from "./cloud-bridge";
import { ConversationPagesContext } from "../panels/conversation-pages";
import { desktopComputerMenu, WorkstationBar } from "./WorkstationBar";
import { selectWebDraftScope } from "../panels/draft-cache";
import { consumeServicesLink, isServicesLink } from "./services-link";
import "../shared/panel.css";
import "../../packages/ui/segmented-capsule.css";
import "../../packages/ui/menu.css";
import "../../packages/ui/tooltip.css";
import { AgentWorkspaceWindow } from "../panels/AgentWorkspaceWindow";

/**
 * Lazy-loaded 1:1 Desktop Web Workbench chunk.
 * Loaded ONLY on desktop viewports (> 840px) so mobile PWA users never
 * download desktop UI styles, AgentWorkspaceWindow, or heavy desktop bundles.
 */
export function DesktopWebWorkbench({ userId, snapshot }: { userId: string; snapshot: CloudBridgeSnapshot }) {
  const deviceId = snapshot.workstation?.deviceId;
  const [initialPage] = useState(() => isServicesLink(window.location) ? "services" as const : undefined);
  const [allowAutoOpen] = useState(() => !initialPage && !new URLSearchParams(window.location.search).has("invite"));
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    selectWebDraftScope(userId, deviceId);
    consumeServicesLink();
    setReady(true);
  }, [userId, deviceId]);
  if (!ready) return null;
  return (
    <>
      <WorkstationBar snapshot={snapshot} />
      <ConversationPagesContext.Provider value={cloudBridge}>
        <AgentWorkspaceWindow
          key={userId}
          initialSettingsPage={initialPage}
          computerMenu={desktopComputerMenu(snapshot, allowAutoOpen)}
          workstationOffline={!snapshot.workstation?.online}
        />
      </ConversationPagesContext.Provider>
    </>
  );
}
