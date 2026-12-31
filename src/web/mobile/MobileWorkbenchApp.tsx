import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { Channel } from "../../../packages/agent/protocol.ts";
import { useI18n } from "../../shared/i18n.ts";
import { computeTasksNavBadgeSummary, formatTasksAttentionCounts, selectTaskRailMatters } from "../../shared/matter-disposition.ts";
import type { MatterAttentionTarget } from "../../shared/matter-attention.ts";
import { useTeamDirectory } from "../../panels/use-team-directory.ts";
import { MobileAppearancePage } from "./MobileAppearancePage.tsx";
import { MobileExternalChannelsPage } from "./MobileExternalChannelsPage.tsx";
import {
  MobileInstallSheet,
  useMobilePwaInstallGuide,
} from "./MobileInstallGuide.tsx";
import { MobileDevicesPage } from "./MobileDevicesPage.tsx";
import { MobileMatterDetail } from "./MobileMatterDetail.tsx";
import { MobileMeTab } from "./MobileMeTab.tsx";
import { MobileNewTaskPage, MobileNewTaskSheet } from "./MobileNewTaskPage.tsx";
import { mobileDirectChatTarget } from "./MobilePartnerHome.tsx";
import { MobilePartnerChat } from "./MobilePartnerChat.tsx";
import { MobilePartnersTab, type MobileChatTarget } from "./MobilePartnersTab.tsx";
import {
  BackChevronIcon,
  MobileHomeSegmentSwitch,
  MobileNavBar,
  MobileConnectionBanner,
  MobileTabBar,
} from "./MobilePrimitives.tsx";
import { MobileTasksTab } from "./MobileTasksTab.tsx";
import { isExternalChannel } from "../../panels/chat-channel-model.ts";
import {
  findChiefOfStaffAgent,
  isMobileChannelUnread,
  mobileNewTaskDraftSlotId,
  normalizeMobileNewTaskProjectId,
} from "./mobile-helpers.ts";
import { personalFilesPage, useMobileNavigation, type MobileMePage } from "./mobile-navigation.ts";
import { useMobileWorkspace } from "./mobile-workspace-store.ts";
import { cloudBridge } from "../cloud-bridge.ts";
import { ALL_WORKSTATIONS_ID } from "../../shared/workstation-presentation.ts";
import { MobileComputerMenu, MobileComputerNotice, MobileComputerStart } from "./MobileComputerMenu.tsx";
import type { MobileSession } from "./mobile-session.ts";
import { isServicesLink } from "../services-link.ts";
import { agentExternalUrl, agentInternalLink } from "../../panels/agent-links.ts";
import type { MatterNewTaskPrefill } from "../../panels/AgentSnippetCard";
import { mergePrefillIntoDraft } from "../../shared/composer-prefill.ts";
import { MobileCardWorkspace } from "./mobile-card-context.ts";
import "./mobile.css";
import "./mobile-account.css";

const ServiceSettings = lazy(() => import("../../settings/ServiceSettings"));
const MobileTeamsPage = lazy(() => import("./MobileTeamsPage.tsx"));

/**
 * Pure Mobile-First Keyline Cloud PWA Workbench.
 * - Partners, tasks and account navigation with pushed views and bottom sheets
 * - Zero desktop layout code or CSS overrides
 * - Shares Keyline themes, light/dark/system appearance, i18n, and cloudBridge realtime RPC layer
 */
export function MobileWorkbenchApp({ session }: { session: MobileSession }) {
  const { tr } = useI18n();
  const [cloudLanding] = useState(() => isServicesLink(window.location) || new URLSearchParams(window.location.search).has("invite"));
  const store = useMobileWorkspace(session, { silentInitialSync: cloudLanding });
  const installGuide = useMobilePwaInstallGuide();
  const computerId = store.isAllDevicesMode ? ALL_WORKSTATIONS_ID : store.bridge.workstation?.deviceId;
  const directory = useTeamDirectory(store.bridge.session?.user.id);
  const navigation = useMobileNavigation(JSON.stringify([store.bridge.session?.user.id, computerId]), session.tab);
  const { tab: activeTab, pages, picker, rootScrollY } = navigation.location;
  const [restorePosition] = useState(() => session.positions.get(JSON.stringify([computerId, activeTab])));
  useLayoutEffect(() => {
    session.choosingWorkspaceOn = "";
    session.tab = activeTab;
  }, [activeTab, session]);

  // Mark document for pure mobile PWA mode
  useLayoutEffect(() => {
    document.documentElement.dataset.webMobilePwa = "true";
    return () => {
      delete document.documentElement.dataset.webMobilePwa;
    };
  }, []);

  const partnersUnread = useMemo(() => {
    const directUnread = store.agents.some(agent => !agent.archived && isMobileChannelUnread(
      store.channels.find(channel => channel.id === mobileDirectChatTarget(store.channels, agent).channelId),
    ));
    if (directUnread) return true;
    return store.channels.some(channel => !channel.archived && isExternalChannel(channel) && isMobileChannelUnread(channel));
  }, [store.agents, store.channels]);
  const tasksBadge = useMemo(
    () => computeTasksNavBadgeSummary(selectTaskRailMatters(store.matters), []),
    [store.matters],
  );
  const [composeSheet, setComposeSheet] = useState<{
    projectId?: string;
    ownerAgentId?: string;
    deviceId?: string;
  } | null>(null);

  const hasPushedPage = pages.length > 0;

  // Let the root tab scroll with the document. Full-screen pages use the visual viewport.
  useLayoutEffect(() => {
    document.documentElement.dataset.mobilePushed = hasPushedPage ? "true" : "false";
    if (!hasPushedPage) window.scrollTo({ top: rootScrollY, behavior: "instant" });
    return () => {
      delete document.documentElement.dataset.mobilePushed;
    };
  }, [activeTab, hasPushedPage, rootScrollY]);

  // Restore only a list's offset after its own data arrives. Never carry a
  // task id, chat, picker or history entry across the computer boundary.
  useLayoutEffect(() => {
    if (store.loading || restorePosition === undefined || !computerId) return;
    const key = JSON.stringify([computerId, activeTab]);
    if (session.positions.get(key) !== restorePosition) return;
    session.positions.delete(key);
    if (!hasPushedPage && !rootScrollY) window.scrollTo({ top: restorePosition, behavior: "instant" });
  }, [store.loading, restorePosition, computerId, activeTab, session, hasPushedPage, rootScrollY]);

  const lastNewTaskPushRef = useRef<{ sig: string; at: number } | null>(null);
  const handleOpenMatter = (taskId: string, target?: MatterAttentionTarget, deviceId?: string) =>
    navigation.pushPage({ kind: "matter", taskId, target, deviceId: deviceId ?? store.resolveTaskDevice(taskId) });
  const resolveChatTarget = (target: MobileChatTarget): MobileChatTarget => ({
    ...target,
    deviceId: target.deviceId ?? store.resolveChatDevice(target.channelId, target.agentId),
  });
  const handleOpenChat = (target: MobileChatTarget) => navigation.pushPage({ kind: "chat", target: resolveChatTarget(target) });
  const openComposeSheet = (next: { projectId?: string; ownerAgentId?: string; deviceId?: string }) => {
    try {
      flushSync(() => {
        setComposeSheet(next);
      });
    } catch {
      setComposeSheet(next);
    }
    if (typeof document !== "undefined") {
      const el = document.getElementById("m-new-task-text") as HTMLTextAreaElement | null;
      if (el && !el.disabled) {
        el.focus({ preventScroll: true });
        const len = el.value.length;
        if (len > 0) {
          try {
            el.setSelectionRange(len, len);
          } catch {
            // ignore selection errors on unsupported browsers
          }
        }
      }
    }
  };
  const openNewTask = (projectId?: string, agentId?: string, deviceId?: string) => {
    const normalizedProjectId = normalizeMobileNewTaskProjectId(projectId);
    const activeAgents = store.agents.filter(a => !a.archived);
    const chief = findChiefOfStaffAgent(activeAgents, store.secretaryAgentId);
    const targetAgent = agentId ? activeAgents.find(a => a.id === agentId) : undefined;
    if (targetAgent && targetAgent.id !== chief?.id) {
      openCardTask({ projectId: normalizedProjectId, agentId: targetAgent.id });
      return;
    }
    openComposeSheet({
      projectId: normalizedProjectId,
      ...(deviceId ? { deviceId } : {}),
    });
  };
  const openCardTask = (prefill: MatterNewTaskPrefill) => {
    const projectId = store.projects.find(p => !p.archived && p.id === prefill.projectId)?.id;
    const activeAgents = store.agents.filter(a => !a.archived);
    const chief = findChiefOfStaffAgent(activeAgents, store.secretaryAgentId);
    const targetAgent = activeAgents.find(a => a.id === prefill.agentId);
    const mentionPrefix = targetAgent && targetAgent.id !== chief?.id ? `@${targetAgent.name} ` : "";
    const rawIncomingText = prefill.text || prefill.title || "";
    const incomingText = mentionPrefix && !rawIncomingText.trimStart().startsWith(mentionPrefix.trim())
      ? `${mentionPrefix}${rawIncomingText.trimStart()}`
      : rawIncomingText;
    const pushSig = `${projectId ?? ""}|${targetAgent?.id ?? ""}|${incomingText}`;
    const now = Date.now();
    if (
      (composeSheet && composeSheet.projectId === projectId && !incomingText)
      || (lastNewTaskPushRef.current?.sig === pushSig && now - lastNewTaskPushRef.current.at < 400)
    ) {
      return;
    }
    lastNewTaskPushRef.current = { sig: pushSig, at: now };
    const { cache, key } = store.draftSlot("new", mobileNewTaskDraftSlotId(projectId));
    const draft = cache.get(key);
    const merged = mergePrefillIntoDraft(draft?.text ?? "", incomingText, draft?.lastPrefilledText);
    cache.set(key, {
      projectId,
      attachments: [],
      ...draft,
      text: merged?.text ?? draft?.text ?? "",
      lastPrefilledText: merged ? merged.nextLastPrefilledText : draft?.lastPrefilledText,
    });
    openComposeSheet({ projectId });
  };
  const openCardLink = (href: string) => {
    const link = agentInternalLink(href);
    if (link?.kind === "task") return handleOpenMatter(link.id);
    if (link?.kind === "task_new") return openCardTask(link);
    if (link?.kind === "artifact") {
      if (!store.workstationOnline) {
        store.showToast(tr("请等「{name}」上线后再下载文件", "Wait for {name} to come online before downloading files", { name: store.workstationName }), "info");
        return;
      }
      void store.downloadArtifact(link.id);
      return;
    }
    if (link?.kind === "agent" && link.view === "chat") {
      const agent = store.agents.find(a => !a.archived && (a.id === link.id || a.slug === link.id));
      if (agent) {
        const chat = resolveChatTarget(mobileDirectChatTarget(store.channels, agent));
        if (link.prefill) {
          const { cache, key } = store.draftSlot("chat", chat.channelId, chat.deviceId);
          const draft = cache.get(key);
          const merged = mergePrefillIntoDraft(draft?.text ?? "", link.prefill);
          if (merged) cache.set(key, { attachments: [], ...draft, text: merged.text });
        }
        return handleOpenChat(chat);
      }
    }
    const url = agentExternalUrl(link?.kind === "browser" && link.url ? link.url : href);
    if (url) {
      window.open(url.href, "_blank", "noopener,noreferrer");
      return;
    }
    store.showToast(tr("请在电脑端打开此链接", "Open this link on your computer"));
  };
  const handlePromoteExternalToTask = (ch: Channel, cleanTitle: string) => {
    openCardTask({
      agentId: ch.primaryAgentId,
      text: tr("跟进外部消息「{title}」：", "Follow up on external chat “{title}”: ", { title: cleanTitle }),
    });
  };
  const handleOpenMePage = (page: MobileMePage) => {
    if (page.kind === "teams") directory.refresh();
    navigation.pushPage(page);
  };
  const openTeams = () => handleOpenMePage({ kind: "teams" });
  const openDevices = () => handleOpenMePage({ kind: "devices" });
  // A restored history entry may predate a change in server capabilities.
  const canShare = !!personalFilesPage(store.bridge.meta?.capabilities);
  const serviceTitle = tr("权益与用量", "Benefits & Usage");
  const sharedResourcesTitle = tr("我的共享资源", "My Shared Resources");
  const tabLabel = activeTab === "partners" ? tr("伙伴", "Partners")
    : activeTab === "me" ? tr("我的", "Me") : tr("任务", "Tasks");

  const handleSelectComputer = (id: string) => {
    if (id === computerId) return;
    if (computerId && !hasPushedPage) session.positions.set(JSON.stringify([computerId, activeTab]), window.scrollY);
    session.tab = activeTab === "me" ? "tasks" : activeTab;
    session.choosingWorkspaceOn = id === ALL_WORKSTATIONS_ID ? "" : id;
    cloudBridge.selectWorkstation(id);
  };
  const menu = (
    <MobileComputerMenu
      store={store}
      chooseWorkspace={!!computerId && computerId !== ALL_WORKSTATIONS_ID && session.choosingWorkspaceOn === computerId}
      onSelect={handleSelectComputer}
      onManage={openDevices}
    />
  );

  const homeSwitch = (
    <MobileHomeSegmentSwitch
      value={activeTab === "partners" ? "partners" : "tasks"}
      partnersUnread={partnersUnread}
      onChange={(next) => navigation.selectTab(next)}
    />
  );

  const meAlertDot =
    store.bridge.wsStatus === "disconnected"
    || store.bridge.wsStatus === "reconnecting";
  const showWorkstationStart = activeTab !== "me" && !store.hasAnyWorkstation;
  const showOfflineNotice = activeTab === "tasks"
    && store.hasAnyWorkstation
    && !store.anyWorkstationOnline;

  const workbench = (
    <div className="m-app" data-mobile-pwa="true" data-active-tab={activeTab}>
      <div className="m-stage">
        <div className="m-root-body" hidden={hasPushedPage}>
          <MobileConnectionBanner
            wsStatus={store.bridge.wsStatus}
            onReconnect={store.reconnect}
          />

          {showWorkstationStart && (
            <MobileComputerStart
              store={store}
              tab={activeTab}
              autoOpen={!cloudLanding && !hasPushedPage}
              onSelect={handleSelectComputer}
              onManage={openDevices}
              onServices={() => handleOpenMePage({ kind: "services" })}
              onTeams={openTeams}
            />
          )}
          {showOfflineNotice && (
            <MobileComputerNotice store={store} tab={activeTab} />
          )}

          {store.hasAnyWorkstation && activeTab === "tasks" && (
            <MobileTasksTab
              store={store}
              attentionCounts={formatTasksAttentionCounts(tasksBadge, true)}
              titleSlot={homeSwitch}
              onOpenMatter={handleOpenMatter}
              onOpenNewTask={openNewTask}
              leading={menu}
            />
          )}

          {store.hasAnyWorkstation && activeTab === "partners" && (
            <MobilePartnersTab
              store={store}
              titleSlot={homeSwitch}
              onOpenChat={handleOpenChat}
              onPromoteExternalToTask={handlePromoteExternalToTask}
              onSelectComputer={handleSelectComputer}
              leading={menu}
            />
          )}

          {activeTab === "me" && (
            <MobileMeTab
              store={store}
              teamCount={directory.teams.length}
              installGuide={installGuide}
              onOpenPage={handleOpenMePage}
            />
          )}
        </div>

        {pages.map((page, index) => {
          const current = index === pages.length - 1;
          const previous = pages[index - 1];
          const personalFilesOnly = page.kind === "services" && page.target === "personal-files" && canShare;
          const pageTitle = personalFilesOnly ? sharedResourcesTitle : serviceTitle;
          const backLabel = previous?.kind === "external-channels" ? tr("外部消息", "External")
            : previous?.kind === "chat" ? tr("对话", "Chat")
            : previous?.kind === "services" ? (previous.target === "personal-files" && canShare ? sharedResourcesTitle : serviceTitle)
            : previous?.kind === "teams" ? tr("团队详情", "Team details")
            : tabLabel;

          return (
            <div key={page.key} hidden={!current}>
              {page.kind === "teams" && (
                <Suspense fallback={<p role="status">{tr("正在读取团队…", "Loading teams…")}</p>}>
                  <MobileTeamsPage
                    store={store}
                    directory={directory}
                    teamId={page.teamId}
                    personalSharing={canShare}
                    inviteCode={navigation.teamInvite}
                    onDismissInvite={navigation.clearTeamInvite}
                    backLabel={backLabel}
                    onBack={navigation.goBack}
                    onSelect={navigation.selectTeam}
                  />
                </Suspense>
              )}
              {page.kind === "services" && (
                <section className="m-pushed-page m-account-page m-services" aria-label={pageTitle}>
                  <MobileNavBar title={pageTitle} left={
                    <button type="button" className="m-nav-back-btn" onClick={navigation.goBack}>
                      <BackChevronIcon />
                      <span>{backLabel}</span>
                    </button>
                  } />
                  <div className="m-scroll">
                    <div className="m-scroll-pad m-account-content">
                      <Suspense fallback={<p className="m-account-loading" role="status">
                        {personalFilesOnly
                          ? tr("正在读取共享资源…", "Loading shared resources…")
                          : tr("正在读取权益与用量…", "Loading benefits and usage…")}
                      </p>}>
                        {current && <ServiceSettings view={personalFilesOnly ? "shared-resources" : "usage"} />}
                      </Suspense>
                    </div>
                  </div>
                </section>
              )}
              {page.kind === "appearance" && <MobileAppearancePage onBack={navigation.goBack} />}
              {page.kind === "devices" && (
                <MobileDevicesPage
                  store={store}
                  onSelectComputer={handleSelectComputer}
                  onSelectAllDevices={() => handleSelectComputer(ALL_WORKSTATIONS_ID)}
                  onDispatchToDevice={(deviceId) => openNewTask(undefined, undefined, deviceId)}
                  onBack={navigation.goBack}
                />
              )}
              {page.kind === "matter" && (
                <MobileMatterDetail
                  taskId={page.taskId}
                  deviceId={page.deviceId}
                  current={current}
                  target={page.target}
                  activeView={page.view}
                  onChangeView={navigation.setMatterView}
                  store={store}
                  backLabel={backLabel}
                  onBack={navigation.goBack}
                />
              )}
              {page.kind === "external-channels" && (
                <MobileExternalChannelsPage
                  store={store}
                  active={current}
                  backLabel={backLabel}
                  onBack={navigation.goBack}
                  onOpenChat={handleOpenChat}
                  onPromoteExternalToTask={handlePromoteExternalToTask}
                />
              )}
              {page.kind === "chat" && (
                <MobilePartnerChat
                  key={resolveChatTarget(page.target).deviceId}
                  target={resolveChatTarget(page.target)}
                  snapshots={session.partnerSnapshots}
                  store={store}
                  active={current}
                  backLabel={backLabel}
                  onBack={navigation.goBack}
                  onOpenMatter={(taskId) => handleOpenMatter(taskId, undefined, resolveChatTarget(page.target).deviceId)}
                />
              )}
              {page.kind === "new-task" && (
                <MobileNewTaskPage
                  defaultProjectId={page.projectId}
                  defaultOwnerAgentId={page.ownerAgentId}
                  defaultDeviceId={page.deviceId}
                  backLabel={backLabel}
                  store={store}
                  picker={current ? picker : null}
                  onOpenPicker={navigation.openPicker}
                  onBack={navigation.goBack}
                  onCreated={(taskId, deviceId) => navigation.finishNewTask(page.key, taskId, deviceId)}
                />
              )}
            </div>
          );
        })}
      </div>

      {!hasPushedPage && (
        <MobileTabBar
          activeTab={activeTab}
          onSelectTab={tab => {
            if (tab === "me" && activeTab !== tab && !directory.loading) directory.refresh();
            navigation.selectTab(tab);
          }}
          onCreateTask={() => openNewTask()}
          canCreateTask={store.anyWorkstationOnline}
          partnersUnread={partnersUnread}
          tasksBadge={Math.max(tasksBadge.total, store.pendingApprovals.length)}
          tasksUrgent={store.pendingApprovals.length > 0}
          meAlertDot={meAlertDot}
        />
      )}

      {/* Unified Bottom Sheet Task Composer */}
      <MobileNewTaskSheet
        open={Boolean(composeSheet)}
        defaultProjectId={composeSheet?.projectId}
        defaultOwnerAgentId={composeSheet?.ownerAgentId}
        defaultDeviceId={composeSheet?.deviceId}
        store={store}
        onClose={() => setComposeSheet(null)}
        onCreated={(taskId, deviceId) => {
          setComposeSheet(null);
          if (taskId) handleOpenMatter(taskId, undefined, deviceId);
        }}
      />

      {/* PWA Add to Home Screen & 60s Handoff Sheet */}
      <MobileInstallSheet guide={installGuide} onToast={store.showToast} />
    </div>
  );

  return (
    <MobileCardWorkspace.Provider value={{
      agents: store.agents, matters: store.matters, onOpenLink: openCardLink, onOpenNewTask: openCardTask,
    }}>
      {workbench}
    </MobileCardWorkspace.Provider>
  );
}
