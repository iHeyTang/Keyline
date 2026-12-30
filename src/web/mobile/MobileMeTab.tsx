import { useMemo, useState, type ReactNode } from "react";
import { formatCloudRegionLabel, formatCloudWsStatusLabel } from "../../shared/cloud-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import type { MobilePwaInstallGuideState } from "./MobileInstallGuide.tsx";
import {
  MobileChiefCommandSheet,
  MobileLegacyChatsSheet,
  MobilePartnerProfileSheet,
} from "./MobilePartnerProfileSheet.tsx";
import type { MobileChatTarget } from "./MobilePartnersTab.tsx";
import { ChevronRightIcon, MobileBottomSheet, MobileNavBar, MobileUserAvatar } from "./MobilePrimitives.tsx";
import { buildMobilePartnerRows, isMobileChannelUnread } from "./mobile-helpers.ts";
import { personalFilesPage, type MobileMePage } from "./mobile-navigation.ts";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";
import "./mobile-preferences.css";

const accountGlyphs = {
  partners: "M10 3.2 11.4 7.1 15.3 8.5 11.4 9.9 10 13.8 8.6 9.9 4.7 8.5 8.6 7.1 10 3.2ZM15.2 12.6l.6 1.7 1.7.6-1.7.6-.6 1.7-.6-1.7-1.7-.6 1.7-.6.6-1.7Z",
  usage: "M3.5 16.2h13m-10.5-3.4V9.5m4 3.3V5m4 7.8v-5",
  shared: "M2.8 7.1a1.5 1.5 0 0 1 1.5-1.5h3.6l1.6 1.7h6.2a1.5 1.5 0 0 1 1.5 1.5v5.6a1.5 1.5 0 0 1-1.5 1.5H4.3a1.5 1.5 0 0 1-1.5-1.5Z",
  teams: "M7.8 9.1a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4Zm-4.5 6.2v-.9a2.9 2.9 0 0 1 2.9-2.9h3.2a2.9 2.9 0 0 1 2.9 2.9v.9m.5-10.4a2.2 2.2 0 0 1 0 4.1m1.5 2.6a2.9 2.9 0 0 1 2.4 2.9v.8",
  devices: "M4.5 4.2h11a1.4 1.4 0 0 1 1.4 1.4v6.7a1.4 1.4 0 0 1-1.4 1.4h-11a1.4 1.4 0 0 1-1.4-1.4V5.6a1.4 1.4 0 0 1 1.4-1.4Zm-2.3 12h15.6",
  appearance: "M10 3.5A6.5 6.5 0 1 1 10 16.5 6.5 6.5 0 0 1 10 3.5Zm0 0v13m0-8 3-3m-3 6 4.7-4.7M10 15l5.7-5.7",
  install: "M10 2.8v9M6.7 8.6 10 12l3.3-3.4M3.6 11.8v3.9a1.6 1.6 0 0 0 1.6 1.5h9.6a1.6 1.6 0 0 0 1.6-1.5v-3.9",
  logout: "M9.1 3.8H5.4a1.6 1.6 0 0 0-1.6 1.6v9.2a1.6 1.6 0 0 0 1.6 1.6h3.7M8.5 10h8m-3.3-3.3 3.3 3.3-3.3 3.3",
} as const;

function AccountGlyph({ name }: { name: keyof typeof accountGlyphs }) {
  return (
    <svg className="m-account-glyph" width="20" height="20" viewBox="0 0 20 20" fill="none"
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={accountGlyphs[name]} />
    </svg>
  );
}

function AccountEntry({ icon, children, value, onClick }: {
  icon: keyof typeof accountGlyphs;
  children: ReactNode;
  value?: ReactNode;
  onClick: () => void;
}) {
  return (
    <button type="button" className="m-list-cell m-account-row" onClick={onClick}>
      <AccountGlyph name={icon} />
      <span className="m-cell-body"><span className="m-cell-title">{children}</span></span>
      {value !== undefined && <span className="m-cell-value">{value}</span>}
      <ChevronRightIcon />
    </button>
  );
}

export function MobileMeTab({
  store,
  teamCount,
  installGuide,
  onOpenPage,
  onOpenNewTask,
  onOpenChat,
}: {
  store: MobileWorkspaceStore;
  teamCount: number;
  installGuide: MobilePwaInstallGuideState;
  onOpenPage: (page: MobileMePage) => void;
  onOpenNewTask?: (projectId?: string, ownerAgentId?: string) => void;
  onOpenChat?: (target: MobileChatTarget) => void;
}) {
  const { tr } = useI18n();
  const [logoutSheetOpen, setLogoutSheetOpen] = useState(false);
  const [chiefSheetOpen, setChiefSheetOpen] = useState(false);
  const [selectedPartnerId, setSelectedPartnerId] = useState<string | null>(null);
  const [legacySheetOpen, setLegacySheetOpen] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const session = store.bridge.session;
  const wsStatus = store.bridge.wsStatus;
  const displayName = session?.user.displayName || session?.user.email;
  const files = personalFilesPage(store.bridge.meta?.capabilities);

  const {
    chiefPartner,
    specialists,
    partners,
    legacyLocalChannels,
  } = useMemo(
    () =>
      buildMobilePartnerRows({
        agents: store.agents ?? [],
        channels: store.channels ?? [],
        approvals: store.pendingApprovals ?? [],
        liveRuns: store.liveRuns ?? [],
        activeAsyncCommands: store.activeAsyncCommands ?? [],
        activeRunCountsByAgent: store.activeRunCountsByAgent,
        matters: store.matters ?? [],
        secretaryAgentId: store.secretaryAgentId,
        providers: store.providers,
        legacyMigratableChannelIds: store.legacyMigratableChannelIds,
      }),
    [
      store.agents,
      store.channels,
      store.pendingApprovals,
      store.liveRuns,
      store.activeAsyncCommands,
      store.activeRunCountsByAgent,
      store.matters,
      store.secretaryAgentId,
      store.providers,
      store.legacyMigratableChannelIds,
    ],
  );

  const selectedPartner = useMemo(() => {
    if (!selectedPartnerId) return null;
    if (chiefPartner?.agent.id === selectedPartnerId) return chiefPartner;
    return specialists.find((row) => row.agent.id === selectedPartnerId)
      ?? partners.find((row) => row.agent.id === selectedPartnerId)
      ?? null;
  }, [selectedPartnerId, chiefPartner, specialists, partners]);

  const legacyHasUnread = useMemo(
    () => legacyLocalChannels.some((ch) => isMobileChannelUnread(ch)),
    [legacyLocalChannels],
  );
  const showPartnersEntry = Boolean((store.hasAnyWorkstation || store.bridge.workstation) && chiefPartner);

  const handleConfirmLogout = async () => {
    setBusyAction(true);
    try {
      await store.logout();
    } finally {
      setBusyAction(false);
      setLogoutSheetOpen(false);
    }
  };

  return (
    <>
      <MobileNavBar title={tr("我的", "Me")} />
      <div className="m-tab-pad m-account-home">
        {session && displayName && (
          <div className="m-account-summary">
            <MobileUserAvatar
              userId={session?.user.id}
              name={displayName}
              email={session?.user.email}
              avatarUrl={session?.user.avatarUrl}
            />
            <div className="m-account-identity">
              <p className="m-account-name">{displayName}</p>
              {displayName !== session.user.email && <p className="m-account-email">{session.user.email}</p>}
              <div className="m-account-connection">
                <span>
                  <span className={`m-live-dot${wsStatus === "connected" ? "" : " is-warn"}`} aria-hidden="true" />
                  {formatCloudWsStatusLabel(wsStatus)}
                </span>
                <span>{formatCloudRegionLabel(session.user.region || store.bridge.meta?.region)}</span>
              </div>
            </div>
          </div>
        )}

        <section className="m-preference-section" aria-labelledby="m-account-workspace">
          <h2 id="m-account-workspace" className="m-preference-heading">{tr("工作区与服务", "Workspace & Services")}</h2>
          <div className="m-list-group">
            {showPartnersEntry && chiefPartner && (
              <AccountEntry
                icon="partners"
                value={(
                  <span className="m-me-partners-value">
                    {legacyHasUnread && (
                      <span
                        className="m-unread-dot"
                        aria-label={tr("有未读历史私聊", "Unread legacy chat")}
                      />
                    )}
                    <span>{chiefPartner.agent.name}</span>
                  </span>
                )}
                onClick={() => setChiefSheetOpen(true)}
              >
                {tr("数字伙伴", "Partner")}
              </AccountEntry>
            )}
            <AccountEntry icon="usage" onClick={() => onOpenPage({ kind: "services" })}>
              {tr("权益与用量", "Benefits & Usage")}
            </AccountEntry>
            {files && (
              <AccountEntry icon="shared" onClick={() => onOpenPage(files)}>
                {tr("我的共享资源", "My Shared Resources")}
              </AccountEntry>
            )}
            <AccountEntry icon="teams" value={teamCount > 0 ? teamCount : undefined} onClick={() => onOpenPage({ kind: "teams" })}>
              {tr("团队管理", "Manage teams")}
            </AccountEntry>
          </div>
        </section>

        <section className="m-preference-section" aria-labelledby="m-account-preferences">
          <h2 id="m-account-preferences" className="m-preference-heading">{tr("设备与偏好", "Devices & Preferences")}</h2>
          <div className="m-list-group">
            <AccountEntry
              icon="devices"
              value={store.workstations.length > 0
                ? tr("{online}/{total} 台电脑在线", "{online}/{total} workstations online", {
                    online: store.onlineWorkstations.length,
                    total: store.workstations.length,
                  })
                : tr("未连接电脑", "No workstation")}
              onClick={() => onOpenPage({ kind: "devices" })}
            >
              {tr("设备管理", "Devices")}
            </AccountEntry>
            <AccountEntry icon="appearance" onClick={() => onOpenPage({ kind: "appearance" })}>
              {tr("外观与语言", "Appearance & Language")}
            </AccountEntry>
            {!installGuide.isStandalone && (
              <AccountEntry
                icon="install"
                onClick={() => {
                  if (installGuide.canNativeInstall) {
                    void installGuide.triggerNativeInstall();
                  } else {
                    installGuide.openGuide();
                  }
                }}
              >
                {tr("添加到主屏幕", "Add to Home Screen")}
              </AccountEntry>
            )}
          </div>
        </section>

        <button type="button" className="m-account-signout" onClick={() => setLogoutSheetOpen(true)}>
          <AccountGlyph name="logout" />
          {tr("退出当前账号", "Sign Out")}
        </button>
      </div>

      {/* Confirm Logout Sheet */}
      <MobileBottomSheet
        open={logoutSheetOpen}
        title={tr("确认退出登录？", "Sign Out of Keyline?")}
        onClose={() => setLogoutSheetOpen(false)}
      >
        <p style={{ margin: 0, fontSize: 14, color: "var(--m-text-2)", lineHeight: 1.5 }}>
          {tr(
            "退出后仅清除当前手机浏览器登录态，不会影响电脑端正在运行的任务。",
            "This only signs out your mobile browser session. Tasks on your desktop remain unaffected.",
          )}
        </p>
        <button
          type="button"
          className="m-btn m-btn-danger m-btn-block"
          disabled={busyAction}
          onClick={() => { void handleConfirmLogout(); }}
        >
          {busyAction ? <span className="m-spinner is-sm" /> : tr("确认退出", "Sign Out")}
        </button>
        <button
          type="button"
          className="m-btn m-btn-secondary m-btn-block"
          onClick={() => setLogoutSheetOpen(false)}
        >
          {tr("取消", "Cancel")}
        </button>
      </MobileBottomSheet>

      <MobileChiefCommandSheet
        open={chiefSheetOpen}
        chief={chiefPartner}
        specialists={specialists}
        legacyLocalChannels={legacyLocalChannels}
        store={store}
        onClose={() => setChiefSheetOpen(false)}
        onStartTask={(agentId) => onOpenNewTask?.(undefined, agentId)}
        onSelectSpecialist={(agentId) => setSelectedPartnerId(agentId)}
        onOpenLegacyChats={() => setLegacySheetOpen(true)}
        onOpenChat={onOpenChat}
      />

      <MobilePartnerProfileSheet
        partner={selectedPartner}
        store={store}
        onClose={() => setSelectedPartnerId(null)}
        onStartTask={(agentId) => onOpenNewTask?.(undefined, agentId)}
        onOpenChat={onOpenChat}
      />

      <MobileLegacyChatsSheet
        open={legacySheetOpen}
        channels={legacyLocalChannels}
        store={store}
        onClose={() => setLegacySheetOpen(false)}
        onOpenChat={onOpenChat}
      />
    </>
  );
}
