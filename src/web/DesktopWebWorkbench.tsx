import { useLayoutEffect, useState } from "react";
import { cloudBridge, isDesktopWorkstationDevice, type CloudBridgeSnapshot } from "./cloud-bridge";
import { ConversationPagesContext } from "../panels/conversation-pages";
import { desktopComputerMenu, WorkstationBar } from "./WorkstationBar";
import { selectWebDraftScope } from "../panels/draft-cache";
import { ALL_WORKSTATIONS_ID } from "../shared/workstation-presentation";
import { consumeServicesLink, isServicesLink } from "./services-link";
import { ensureWindowsCjkFont } from "../shared/windows-platform";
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
  const isAll = snapshot.workstationState === "all";
  const deviceId = isAll ? ALL_WORKSTATIONS_ID : snapshot.workstation?.deviceId;
  const computers = snapshot.devices.filter(isDesktopWorkstationDevice);
  const anyOnline = isAll
    ? computers.some(d => d.online)
    : Boolean(snapshot.workstation?.online);
  const [initialPage] = useState(() => isServicesLink(window.location) ? "services" as const : undefined);
  const [allowAutoOpen] = useState(() => !initialPage && !new URLSearchParams(window.location.search).has("invite"));
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    void ensureWindowsCjkFont();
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
          key={`${userId}:${deviceId ?? ""}`}
          initialSettingsPage={initialPage}
          computerMenu={desktopComputerMenu(snapshot, allowAutoOpen)}
          workstationOffline={!anyOnline}
        />
      </ConversationPagesContext.Provider>
    </>
  );
}
