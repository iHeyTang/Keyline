import { useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import type {
  ResolvedWorkspacePanelContribution,
  WorkspaceContextSnapshot,
} from "../../packages/agent/plugins/types.ts";
import type { ToolContextCapture } from "../shared/tool-view-context";
import type { ConversationSidebarExtension } from "./ConversationSidebar";
import { PluginWebviewHost } from "./PluginWebviewHost";
import { formatShortcutBadge } from "./WorkspaceBottomDrawer";

// Mount plugin webview lazily once the user actually views the tab, then keep
// the iframe alive across tab switches or brief sidebar collapses until closed.
function PluginSidebarSession({ active, children }: { active: boolean; children: ReactNode }) {
  const [mounted, setMounted] = useState(active);
  useLayoutEffect(() => {
    if (active) setMounted(true);
  }, [active]);
  return mounted ? children : null;
}

export interface BuildPluginSidebarExtensionsOptions {
  panels: readonly ResolvedWorkspacePanelContribution[];
  context: WorkspaceContextSnapshot | null;
  captureRef?: RefObject<ToolContextCapture | null>;
  onOpenBrowserUrl?: (url: string, title?: string) => void;
  onCloseDrawer?: () => void;
  onOpenPanel?: (pluginSlug: string, panelId: string) => void;
  onBindMatterWorkspace?: (workspacePath: string | null) => Promise<unknown>;
  onRefreshWorkspace?: () => void;
}

export function buildPluginSidebarExtensions({
  panels,
  context,
  captureRef,
  onOpenBrowserUrl,
  onCloseDrawer,
  onOpenPanel,
  onBindMatterWorkspace,
  onRefreshWorkspace,
}: BuildPluginSidebarExtensionsOptions): ConversationSidebarExtension[] {
  return panels.map((panel): ConversationSidebarExtension => {
    const isTerminal = panel.icon === "terminal" || panel.pluginSlug === "keyline-terminal" || panel.panelId === "terminal";
    return {
      id: `plugin:${panel.pluginSlug}:${panel.panelId}`,
      label: panel.title,
      icon: isTerminal ? "terminal" : "plugin",
      shortcutHint: formatShortcutBadge(panel.shortcut) || undefined,
      launcherGroup: isTerminal || (panel.priority ?? 0) >= 50 ? "primary" : "plugin",
      keepAlive: true,
      workbenchSource: {
        kind: "plugin",
        label: panel.title,
        key: JSON.stringify([panel.pluginSlug, panel.panelId]),
        capture: async () => await captureRef?.current?.() ?? {},
      },
      renderContent: ({ open, active, tab }) => (
        context ? (
          <PluginSidebarSession key={`${panel.pluginSlug}:${panel.panelId}:${tab?.id ?? "default"}`} active={open && active}>
            <PluginWebviewHost
              captureContextRef={captureRef}
              pluginSlug={panel.pluginSlug}
              panelId={panel.panelId}
              title={panel.title}
              context={context}
              visible={open && active}
              onOpenBrowserUrl={onOpenBrowserUrl}
              onCloseDrawer={onCloseDrawer}
              onOpenPanel={onOpenPanel}
              onBindMatterWorkspace={onBindMatterWorkspace}
              onRefreshWorkspace={onRefreshWorkspace}
            />
          </PluginSidebarSession>
        ) : null
      ),
    };
  });
}
