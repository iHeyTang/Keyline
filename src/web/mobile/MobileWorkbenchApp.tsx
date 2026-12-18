import { useCallback, useEffect, useMemo, useState } from "react";
import { useI18n } from "../../shared/i18n.ts";
import { computeTasksNavBadgeSummary } from "../../shared/matter-disposition.ts";
import { summarizePartnersNavActivity } from "../../panels/partner-sidebar-status.ts";
import { countPendingChatApprovalsByChannel } from "../../shared/approval-presentation.ts";
import { MobileAppearancePage } from "./MobileAppearancePage.tsx";
import { MobileApprovalsTab } from "./MobileApprovalsTab.tsx";
import {
  MobileInstallSheet,
  useMobilePwaInstallGuide,
} from "./MobileInstallGuide.tsx";
import { MobileDevicesPage } from "./MobileDevicesPage.tsx";
import { MobileMatterDetail } from "./MobileMatterDetail.tsx";
import { MobileMeTab, type MobileMePage } from "./MobileMeTab.tsx";
import { MobileNewTaskSheet } from "./MobileNewTaskSheet.tsx";
import { MobilePartnerChat } from "./MobilePartnerChat.tsx";
import { MobilePartnersTab, type MobileChatTarget } from "./MobilePartnersTab.tsx";
import {
  CheckIcon,
  MobileBottomSheet,
  MobileConnectionBanner,
  MobileTabBar,
  MobileToastHost,
} from "./MobilePrimitives.tsx";
import { MobileTasksTab } from "./MobileTasksTab.tsx";
import type { MobileRootTab } from "./mobile-helpers.ts";
import { useMobileWorkspace } from "./mobile-workspace-store.ts";
import "./mobile.css";

/**
 * Pure Mobile-First Keyline Cloud PWA Workbench.
 * - Native iOS / WeChat interaction paradigm: 4-tab bottom bar + push/pop full-screen detail views + Bottom Sheets
 * - Zero desktop layout code or CSS overrides
 * - Shares Keyline themes, light/dark/system appearance, i18n, and cloudBridge realtime RPC layer
 */
export function MobileWorkbenchApp() {
  const { tr } = useI18n();
  const store = useMobileWorkspace();
  const installGuide = useMobilePwaInstallGuide();
  const [activeTab, setActiveTab] = useState<MobileRootTab>("tasks");
  const [activeMatterId, setActiveMatterId] = useState<string | null>(null);
  const [mePage, setMePage] = useState<MobileMePage | null>(null);
  const [activeChat, setActiveChat] = useState<MobileChatTarget | null>(null);
  const [orgSheetOpen, setOrgSheetOpen] = useState(false);
  const [newTaskSheetState, setNewTaskSheetState] = useState<{ open: boolean; projectId?: string }>({
    open: false,
  });

  // Track visualViewport height so iOS/Android soft keyboards smoothly resize the app container
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const syncViewportHeight = () => {
      document.documentElement.style.setProperty("--m-vvh", `${Math.round(vv.height)}px`);
    };
    syncViewportHeight();
    vv.addEventListener("resize", syncViewportHeight);
    vv.addEventListener("scroll", syncViewportHeight);
    return () => {
      vv.removeEventListener("resize", syncViewportHeight);
      vv.removeEventListener("scroll", syncViewportHeight);
      document.documentElement.style.removeProperty("--m-vvh");
    };
  }, []);

  // Mark document for pure mobile PWA mode
  useEffect(() => {
    document.documentElement.dataset.webMobilePwa = "true";
    return () => {
      delete document.documentElement.dataset.webMobilePwa;
    };
  }, []);

  const tasksBadge = useMemo(
    () => computeTasksNavBadgeSummary(store.matters, []).total,
    [store.matters],
  );

  const partnersApprovalBadge = useMemo(() => {
    const byChannel = countPendingChatApprovalsByChannel(store.pendingApprovals);
    let total = 0;
    for (const count of byChannel.values()) total += count;
    return total;
  }, [store.pendingApprovals]);

  const partnersLive = useMemo(() => {
    const summary = summarizePartnersNavActivity({
      liveRuns: store.liveRuns,
      activeAsyncCommands: store.activeAsyncCommands,
      pendingChatApprovalCount: partnersApprovalBadge,
    });
    return summary.status === "running";
  }, [store.liveRuns, store.activeAsyncCommands, partnersApprovalBadge]);

  const hasPushedPage = Boolean(activeMatterId || activeChat || mePage);

  // Sync pushed state to documentElement so root tabs scroll natively (prevents iOS 26 PWA top blur)
  // while pushed chat/matter pages lock cleanly to visualViewport for soft-keyboard composer tracking.
  useEffect(() => {
    document.documentElement.dataset.mobilePushed = hasPushedPage ? "true" : "false";
    if (!hasPushedPage) {
      window.scrollTo({ top: 0, behavior: "instant" });
    }
    return () => {
      delete document.documentElement.dataset.mobilePushed;
    };
  }, [hasPushedPage]);

  const handleOpenMatter = useCallback((taskId: string) => {
    setActiveChat(null);
    setActiveMatterId(taskId);
  }, []);

  const handleOpenChat = useCallback((target: MobileChatTarget) => {
    setActiveMatterId(null);
    setActiveChat(target);
  }, []);

  const handleSelectTab = useCallback((tab: MobileRootTab) => {
    setActiveTab(tab);
    setMePage(null);
    setActiveMatterId(null);
    setActiveChat(null);
  }, []);

  const meAlertDot =
    store.bridge.wsStatus === "disconnected"
    || store.bridge.wsStatus === "reconnecting"
    || store.onlineWorkstations.length === 0;

  return (
    <div className="m-app" data-mobile-pwa="true">
      <div className="m-stage">
        {!hasPushedPage && (
          <div className="m-root-body">
            <MobileConnectionBanner
              wsStatus={store.bridge.wsStatus}
              onlineWorkstationCount={store.onlineWorkstations.length}
              onReconnect={store.reconnect}
            />

            {activeTab === "tasks" && (
              <MobileTasksTab
                store={store}
                onOpenMatter={handleOpenMatter}
                onOpenNewTask={(projectId) => setNewTaskSheetState({ open: true, projectId })}
                onOpenOrgSwitcher={() => setOrgSheetOpen(true)}
              />
            )}

            {activeTab === "partners" && (
              <MobilePartnersTab
                store={store}
                onOpenChat={handleOpenChat}
                onOpenOrgSwitcher={() => setOrgSheetOpen(true)}
              />
            )}

            {activeTab === "approvals" && (
              <MobileApprovalsTab
                store={store}
                onOpenMatter={handleOpenMatter}
              />
            )}

            {activeTab === "me" && (
              <MobileMeTab
                store={store}
                installGuide={installGuide}
                onOpenOrgSwitcher={() => setOrgSheetOpen(true)}
                onOpenPage={setMePage}
              />
            )}
          </div>
        )}

        {mePage === "appearance" && <MobileAppearancePage onBack={() => setMePage(null)} />}
        {mePage === "devices" && <MobileDevicesPage store={store} onBack={() => setMePage(null)} />}

        {activeMatterId && (
          <MobileMatterDetail
            key={activeMatterId}
            taskId={activeMatterId}
            store={store}
            onBack={() => setActiveMatterId(null)}
          />
        )}

        {activeChat && (
          <MobilePartnerChat
            key={activeChat.channelId}
            target={activeChat}
            store={store}
            onBack={() => setActiveChat(null)}
            onOpenMatter={handleOpenMatter}
          />
        )}
      </div>

      {!hasPushedPage && (
        <MobileTabBar
          activeTab={activeTab}
          onSelectTab={handleSelectTab}
          tasksBadge={tasksBadge}
          partnersLive={partnersLive}
          partnersApprovalBadge={partnersApprovalBadge}
          approvalsBadge={store.pendingApprovals.length}
          meAlertDot={meAlertDot}
        />
      )}

      {/* Workspace / Organization Switcher Bottom Sheet */}
      <MobileBottomSheet
        open={orgSheetOpen}
        title={tr("切换工作空间", "Switch Workspace")}
        onClose={() => setOrgSheetOpen(false)}
      >
        {store.organizations.filter((o) => !o.archived).length === 0 ? (
          <p style={{ margin: 0, fontSize: 14, color: "var(--m-text-2)" }}>
            {tr("暂无可切换的工作空间。", "No workspaces available.")}
          </p>
        ) : (
          store.organizations
            .filter((o) => !o.archived)
            .map((org) => {
              const selected = org.id === store.activeOrg?.id;
              return (
                <button
                  key={org.id}
                  type="button"
                  className={`m-action-item${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    setOrgSheetOpen(false);
                    if (!selected) void store.switchOrganization(org.id);
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                    <span
                      className="m-org-dot"
                      style={{ width: 9, height: 9, background: org.color || "var(--m-text)" }}
                    />
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {org.name}
                    </span>
                  </span>
                  {selected && <CheckIcon />}
                </button>
              );
            })
        )}
      </MobileBottomSheet>

      {/* New Task Bottom Sheet */}
      <MobileNewTaskSheet
        open={newTaskSheetState.open}
        defaultProjectId={newTaskSheetState.projectId}
        store={store}
        onClose={() => setNewTaskSheetState({ open: false })}
        onCreated={(taskId) => {
          setActiveTab("tasks");
          handleOpenMatter(taskId);
        }}
      />

      {/* PWA Add to Home Screen & 60s Handoff Sheet */}
      <MobileInstallSheet guide={installGuide} onToast={store.showToast} />

      {/* Global Floating Toast */}
      <MobileToastHost toast={store.toast} onDismiss={store.dismissToast} />
    </div>
  );
}
