import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useState } from "react";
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
import { MobileNewTaskPage } from "./MobileNewTaskPage.tsx";
import { MobilePartnerChat } from "./MobilePartnerChat.tsx";
import { MobilePartnersTab, type MobileChatTarget } from "./MobilePartnersTab.tsx";
import {
  BackChevronIcon,
  MobileNavBar,
  CheckIcon,
  MobileBottomSheet,
  MobileConnectionBanner,
  MobileTabBar,
} from "./MobilePrimitives.tsx";
import { MobileTasksTab } from "./MobileTasksTab.tsx";
import { useMobileNavigation } from "./mobile-navigation.ts";
import { useMobileWorkspace } from "./mobile-workspace-store.ts";
import { isServicesLink } from "../services-link.ts";
import "./mobile.css";

const ServiceSettings = lazy(() => import("../../settings/ServiceSettings"));

/**
 * Pure Mobile-First Keyline Cloud PWA Workbench.
 * - Native iOS / WeChat interaction paradigm: 4-tab bottom bar + push/pop full-screen detail views + Bottom Sheets
 * - Zero desktop layout code or CSS overrides
 * - Shares Keyline themes, light/dark/system appearance, i18n, and cloudBridge realtime RPC layer
 */
export function MobileWorkbenchApp() {
  const { tr } = useI18n();
  const [servicesLanding] = useState(() => isServicesLink(window.location));
  const store = useMobileWorkspace({ silentInitialSync: servicesLanding });
  const installGuide = useMobilePwaInstallGuide();
  const navigation = useMobileNavigation(store.bridge.session?.user.id ?? "");
  const { tab: activeTab, pages, picker, rootScrollY } = navigation.location;
  const [orgSheetOpen, setOrgSheetOpen] = useState(false);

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

  const hasPushedPage = pages.length > 0;

  // Let the root tab scroll with the document. Full-screen pages use the visual viewport.
  useLayoutEffect(() => {
    document.documentElement.dataset.mobilePushed = hasPushedPage ? "true" : "false";
    if (!hasPushedPage) window.scrollTo({ top: rootScrollY, behavior: "instant" });
    return () => {
      delete document.documentElement.dataset.mobilePushed;
    };
  }, [activeTab, hasPushedPage, rootScrollY]);

  const handleOpenMatter = (taskId: string) => navigation.pushPage({ kind: "matter", taskId });
  const handleOpenChat = (target: MobileChatTarget) => navigation.pushPage({ kind: "chat", target });
  const handleOpenMePage = (kind: MobileMePage) => navigation.pushPage({ kind });

  const meAlertDot =
    store.bridge.wsStatus === "disconnected"
    || store.bridge.wsStatus === "reconnecting"
    || store.onlineWorkstations.length === 0;

  return (
    <div className="m-app" data-mobile-pwa="true">
      <div className="m-stage">
        <div className="m-root-body" hidden={hasPushedPage}>
          <MobileConnectionBanner
            wsStatus={store.bridge.wsStatus}
            onlineWorkstationCount={store.onlineWorkstations.length}
            onReconnect={store.reconnect}
          />

          {activeTab === "tasks" && (
            <MobileTasksTab
              store={store}
              onOpenMatter={handleOpenMatter}
              onOpenNewTask={(projectId) => navigation.pushPage({ kind: "new-task", projectId })}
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
              onOpenPage={handleOpenMePage}
            />
          )}
        </div>

        {pages.map((page, index) => {
          const current = index === pages.length - 1;
          const backLabel = pages[index - 1]?.kind === "chat"
            ? tr("对话", "Chat")
            : activeTab === "approvals" ? tr("审批", "Approvals") : tr("任务", "Tasks");

          return (
            <div key={page.key} hidden={!current}>
              {page.kind === "services" && (
                <section className="m-pushed-page m-services" aria-label={tr("增值服务", "Add-on Services")}>
                  <MobileNavBar title={tr("增值服务", "Add-on Services")} left={
                    <button type="button" className="m-nav-back-btn" onClick={navigation.goBack}>
                      <BackChevronIcon />
                      <span>{tr("我的", "Me")}</span>
                    </button>
                  } />
                  <div className="m-scroll">
                    <div className="m-scroll-pad">
                      <Suspense fallback={<p role="status">{tr("正在读取增值服务…", "Loading add-on services…")}</p>}>
                        <ServiceSettings />
                      </Suspense>
                    </div>
                  </div>
                </section>
              )}
              {page.kind === "appearance" && <MobileAppearancePage onBack={navigation.goBack} />}
              {page.kind === "devices" && <MobileDevicesPage store={store} onBack={navigation.goBack} />}
              {page.kind === "matter" && (
                <MobileMatterDetail
                  taskId={page.taskId}
                  store={store}
                  backLabel={backLabel}
                  onBack={navigation.goBack}
                />
              )}
              {page.kind === "chat" && (
                <MobilePartnerChat
                  target={page.target}
                  store={store}
                  active={current}
                  onBack={navigation.goBack}
                  onOpenMatter={handleOpenMatter}
                />
              )}
              {page.kind === "new-task" && (
                <MobileNewTaskPage
                  defaultProjectId={page.projectId}
                  store={store}
                  picker={current ? picker : null}
                  onOpenPicker={navigation.openPicker}
                  onBack={navigation.goBack}
                  onCreated={(taskId) => navigation.finishNewTask(page.key, taskId)}
                />
              )}
            </div>
          );
        })}
      </div>

      {!hasPushedPage && (
        <MobileTabBar
          activeTab={activeTab}
          onSelectTab={navigation.selectTab}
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

      {/* PWA Add to Home Screen & 60s Handoff Sheet */}
      <MobileInstallSheet guide={installGuide} onToast={store.showToast} />
    </div>
  );
}
