import { useLayoutEffect } from "react";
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
export function DesktopWebWorkbench({ userId }: { userId: string }) {
  const initialPage = isServicesLink(window.location) ? "services" : undefined;
  useLayoutEffect(() => { consumeServicesLink(); }, []);
  return <AgentWorkspaceWindow key={userId} initialSettingsPage={initialPage} />;
}
