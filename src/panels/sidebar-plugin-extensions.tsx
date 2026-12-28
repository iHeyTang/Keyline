import { useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import type {
  ResolvedWorkspacePanelContribution,
  WorkspaceContextSnapshot,
} from "../../packages/agent/plugins/types.ts";
import type { ToolContextCapture } from "../shared/tool-view-context";
import type { ConversationSidebarExtension, SidebarExtensionIconKind } from "./ConversationSidebar";
import { PluginWebviewHost } from "./PluginWebviewHost";
import { formatShortcutBadge } from "./WorkspaceBottomDrawer";

const KNOWN_SIDEBAR_ICON_KINDS = new Set<SidebarExtensionIconKind>([
  "overview",
  "files",
  "wiki",
  "tasks",
  "partners",
  "memory",
  "browser",
  "tools",
  "terminal",
  "plugin",
  "resource",
]);

function resolvePluginSidebarIconKind(panel: ResolvedWorkspacePanelContribution): SidebarExtensionIconKind {
  const raw = panel.icon?.trim().toLowerCase();
  if (raw === "terminal" || panel.pluginSlug === "keyline-terminal" || panel.panelId === "terminal") {
    return "terminal";
  }
  if (raw && KNOWN_SIDEBAR_ICON_KINDS.has(raw as SidebarExtensionIconKind)) {
    return raw as SidebarExtensionIconKind;
  }
  return "plugin";
}

function renderPluginCustomTabIcon(rawIcon?: string): ReactNode {
  const icon = rawIcon?.trim();
  if (!icon) return null;
  if (/^(https?:\/\/|data:image\/)/i.test(icon)) {
    return <img src={icon} width={14} height={14} alt="" draggable={false} className="pp-ws-tab-favicon" />;
  }
  // Treat short non-ASCII strings (e.g. emoji glyphs) as custom plugin tab icons,
  // while leaving ASCII icon names (like "terminal") to SidebarExtensionGlyph.
  if (!/^[a-z0-9_-]+$/i.test(icon) && icon.length <= 8) {
    return <span className="pp-ws-tab-emoji-icon">{icon}</span>;
  }
  return null;
}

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
    const iconKind = resolvePluginSidebarIconKind(panel);
    const isTerminal = iconKind === "terminal";
    const customIconNode = renderPluginCustomTabIcon(panel.icon);
    return {
      id: `plugin:${panel.pluginSlug}:${panel.panelId}`,
      label: panel.title,
      icon: iconKind,
      ...(customIconNode ? { renderTabIcon: () => customIconNode } : {}),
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
