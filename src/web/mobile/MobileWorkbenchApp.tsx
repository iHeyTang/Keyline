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
import { WorkstationBar } from "../WorkstationBar.tsx";
import { isServicesLink } from "../services-link.ts";
import "./mobile.css";

const ServiceSettings = lazy(() => import("../../settings/ServiceSettings"));
const MobileTeamsPage = lazy(() => import("./MobileTeamsPage.tsx"));

/**
 * Pure Mobile-First Keyline Cloud PWA Workbench.
 * - Native iOS / WeChat interaction paradigm: 4-tab bottom bar + push/pop full-screen detail views + Bottom Sheets
 * - Zero desktop layout code or CSS overrides
 * - Shares Keyline themes, light/dark/system appearance, i18n, and cloudBridge realtime RPC layer
 */
export function MobileWorkbenchApp() {
  const { tr } = useI18n();
  const [cloudLanding] = useState(() => isServicesLink(window.location) || new URLSearchParams(window.location.search).has("invite"));
  const store = useMobileWorkspace({ silentInitialSync: cloudLanding });
  const installGuide = useMobilePwaInstallGuide();
  const navigation = useMobileNavigation(JSON.stringify([store.bridge.session?.user.id, store.bridge.workstation?.deviceId]));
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
    || store.bridge.wsStatus === "reconnecting";

  return (
    <div className="m-app" data-mobile-pwa="true">
      <div className="m-stage">
        <div className="m-root-body" hidden={hasPushedPage}>
          <MobileConnectionBanner
            wsStatus={store.bridge.wsStatus}
            onReconnect={store.reconnect}
          />

          {activeTab !== "me" && <WorkstationBar snapshot={store.bridge} />}
          {activeTab !== "me" && !store.bridge.workstation && (
            <>
              <MobileNavBar title={activeTab === "tasks" ? tr("任务", "Tasks") : activeTab === "partners" ? tr("伙伴", "Partners") : tr("审批", "Approvals")} />
              <div className="m-empty">
                <h3>{store.workstations.length ? tr("选择要访问的电脑", "Choose a computer") : tr("连接你的电脑", "Connect your computer")}</h3>
                <p>{tr("任务、伙伴和审批来自你选择的电脑。团队资料可以直接访问。", "Tasks, partners and approvals belong to the selected computer. Team resources are available independently.")}</p>
                <button type="button" className="m-btn m-btn-secondary m-btn-sm" onClick={() => handleOpenMePage("teams")}>
                  {tr("我的团队", "My Teams")}
                </button>
              </div>
            </>
          )}

          {store.bridge.workstation && activeTab === "tasks" && (
            <MobileTasksTab
              store={store}
              onOpenMatter={handleOpenMatter}
              onOpenNewTask={(projectId) => navigation.pushPage({ kind: "new-task", projectId })}
              onOpenOrgSwitcher={() => setOrgSheetOpen(true)}
            />
          )}

          {store.bridge.workstation && activeTab === "partners" && (
            <MobilePartnersTab
              store={store}
              onOpenChat={handleOpenChat}
              onOpenOrgSwitcher={() => setOrgSheetOpen(true)}
            />
          )}

          {store.bridge.workstation && activeTab === "approvals" && (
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
              {page.kind === "teams" && (
                <Suspense fallback={<p role="status">{tr("正在读取团队…", "Loading teams…")}</p>}>
                  <MobileTeamsPage
                    store={store}
                    teamId={page.teamId}
                    inviteCode={navigation.teamInvite}
                    onDismissInvite={navigation.clearTeamInvite}
                    onBack={navigation.goBack}
                    onSelect={navigation.selectTeam}
                    onServices={() => handleOpenMePage("services")}
                  />
                </Suspense>
              )}
              {page.kind === "services" && (
                <section className="m-pushed-page m-services" aria-label={tr("增值服务", "Add-on Services")}>
                  <MobileNavBar title={tr("增值服务", "Add-on Services")} left={
                    <button type="button" className="m-nav-back-btn" onClick={navigation.goBack}>
                      <BackChevronIcon />
                      <span>{pages[index - 1]?.kind === "teams" ? tr("团队", "Teams") : tr("我的", "Me")}</span>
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
        open={orgSheetOpen && store.canSwitchOrganization}
        title={tr("切换个人工作区", "Switch personal workspace")}
        onClose={() => setOrgSheetOpen(false)}
      >
        {store.availableOrganizations.map((org) => {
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
        })}
      </MobileBottomSheet>

      {/* PWA Add to Home Screen & 60s Handoff Sheet */}
      <MobileInstallSheet guide={installGuide} onToast={store.showToast} />
    </div>
  );
}
