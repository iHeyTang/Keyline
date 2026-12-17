import { useMemo } from "react";
import { Tooltip } from "../../packages/ui/index.js";
import type { BrowserWorkspaceSnapshot } from "../../packages/agent/protocol.ts";
import {
  browserTabMatchesScope,
  type BrowserConversationScope,
} from "../shared/browser-library";
import { useI18n } from "../shared/i18n";
import {
  SidebarSettingsGlyph,
  type ConversationSidebarExtension,
} from "./ConversationSidebar";
import { EmbeddedBrowserView } from "./EmbeddedBrowserView";

export interface UseConversationBrowserExtensionOptions {
  scope: BrowserConversationScope;
  snapshot?: BrowserWorkspaceSnapshot | null;
  onSnapshotChange?: (next: BrowserWorkspaceSnapshot) => void;
  preferredTabId?: string | null;
  occluded?: boolean;
  onOpenSettings?: () => void;
}

export function useConversationBrowserExtension({
  scope,
  snapshot,
  onSnapshotChange,
  preferredTabId,
  occluded = false,
  onOpenSettings,
}: UseConversationBrowserExtensionOptions): {
  extension: ConversationSidebarExtension;
  scopedTabCount: number;
  hasAwaitingTakeover: boolean;
} {
  const { tr } = useI18n();
  const normalizedScope = useMemo<BrowserConversationScope>(() => ({
    kind: scope.kind,
    ...(scope.taskId ? { taskId: scope.taskId } : {}),
    ...(scope.channelId ? { channelId: scope.channelId } : {}),
    ...(scope.agentId ? { agentId: scope.agentId } : {}),
  }), [scope.kind, scope.taskId, scope.channelId, scope.agentId]);

  const scopedTabs = useMemo(() => {
    const tabs = snapshot?.tabs ?? [];
    return tabs.filter((tab) => browserTabMatchesScope(tab, normalizedScope));
  }, [snapshot?.tabs, normalizedScope]);

  const hasAwaitingTakeover = useMemo(
    () => scopedTabs.some((tab) => tab.controlState === "awaiting_human"),
    [scopedTabs],
  );

  const extension = useMemo<ConversationSidebarExtension>(() => ({
    id: "browser",
    label: tr("浏览器", "Browser"),
    badge: scopedTabs.length,
    statusDot: hasAwaitingTakeover
      ? { tone: "warn", label: tr("有网页等待接管", "Page awaiting takeover") }
      : undefined,
    renderHeaderActions: ({ usesExternalHeader }) => (
      onOpenSettings ? (
        <Tooltip content={tr("浏览器设置", "Browser settings")} placement="down" renderAnchor={(props) => (
          <button
            {...props}
            type="button"
            className={usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn"}
            aria-label={tr("浏览器设置", "Browser settings")}
            onClick={onOpenSettings}
          >
            <SidebarSettingsGlyph />
          </button>
        )} />
      ) : null
    ),
    renderContent: ({ open, fullscreen }) => (
      open ? (
        <div className="pp-ws-browser-wrap">
          <EmbeddedBrowserView
            snapshot={snapshot ?? null}
            onSnapshotChange={onSnapshotChange}
            scope={normalizedScope}
            fullscreen={fullscreen}
            occluded={occluded}
            preferredTabId={preferredTabId}
            onOpenSettings={onOpenSettings}
          />
        </div>
      ) : null
    ),
  }), [
    tr,
    scopedTabs.length,
    hasAwaitingTakeover,
    onOpenSettings,
    snapshot,
    onSnapshotChange,
    normalizedScope,
    occluded,
    preferredTabId,
  ]);

  return {
    extension,
    scopedTabCount: scopedTabs.length,
    hasAwaitingTakeover,
  };
}
