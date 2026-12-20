import { useState } from "react";
import { formatCloudRegionLabel, formatCloudWsStatusLabel } from "../../shared/cloud-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import type { MobilePwaInstallGuideState } from "./MobileInstallGuide.tsx";
import { ChevronRightIcon, MobileBottomSheet, MobileNavBar, MobileUserAvatar } from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export type MobileMePage = "appearance" | "devices" | "teams" | "services";

export function MobileMeTab({
  store,
  installGuide,
  onOpenOrgSwitcher,
  onOpenPage,
}: {
  store: MobileWorkspaceStore;
  installGuide: MobilePwaInstallGuideState;
  onOpenOrgSwitcher: () => void;
  onOpenPage: (page: MobileMePage) => void;
}) {
  const { tr } = useI18n();
  const [logoutSheetOpen, setLogoutSheetOpen] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const session = store.bridge.session;
  const wsStatus = store.bridge.wsStatus;
  const displayName = session?.user.displayName || session?.user.email;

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
      <div className="m-tab-pad">
        {session && displayName && (
          <div className="m-card m-profile-card">
            <MobileUserAvatar name={displayName} />
            <div className="m-profile-info">
              <div className="m-profile-name">{displayName}</div>
              {displayName !== session.user.email && <div className="m-profile-email">{session.user.email}</div>}
              <div className="m-profile-badges">
                <span className={`m-pill ${wsStatus === "connected" ? "is-ok" : "is-warn"}`}>
                  <span className={`m-live-dot${wsStatus === "connected" ? "" : " is-warn"}`} />
                  {formatCloudWsStatusLabel(wsStatus)}
                </span>
                <span className="m-pill is-muted">
                  {formatCloudRegionLabel(session.user.region || store.bridge.meta?.region)}
                </span>
              </div>
            </div>
          </div>
        )}

        <div className="m-list-group">
          {store.canSwitchOrganization && (
            <button type="button" className="m-list-cell" onClick={onOpenOrgSwitcher}>
              <span className="m-cell-body">
                <span className="m-cell-title">{tr("个人工作区", "Personal workspace")}</span>
              </span>
              <span className="m-cell-value">{store.activeOrg?.name}</span>
              <ChevronRightIcon />
            </button>
          )}
          <button type="button" className="m-list-cell" onClick={() => onOpenPage("teams")}>
            <span className="m-cell-body">
              <span className="m-cell-title">{tr("团队", "Teams")}</span>
            </span>
            <ChevronRightIcon />
          </button>
          <button type="button" className="m-list-cell" onClick={() => onOpenPage("services")}>
            <span className="m-cell-body">
              <span className="m-cell-title">{tr("增值服务", "Add-on Services")}</span>
            </span>
            <ChevronRightIcon />
          </button>
          <button type="button" className="m-list-cell" onClick={() => onOpenPage("devices")}>
            <span className="m-cell-body">
              <span className="m-cell-title">{tr("设备管理", "Devices")}</span>
            </span>
            <span className="m-cell-value">
              {store.workstations.length > 0
                ? tr("{online}/{total} 台电脑在线", "{online}/{total} workstations online", {
                    online: store.onlineWorkstations.length,
                    total: store.workstations.length,
                  })
                : tr("未连接电脑", "No workstation")}
            </span>
            <ChevronRightIcon />
          </button>
          <button type="button" className="m-list-cell" onClick={() => onOpenPage("appearance")}>
            <span className="m-cell-body">
              <span className="m-cell-title">{tr("外观与语言", "Appearance & Language")}</span>
            </span>
            <ChevronRightIcon />
          </button>
          {!installGuide.isStandalone && (
            <button
              type="button"
              className="m-list-cell"
              onClick={() => {
                if (installGuide.canNativeInstall) {
                  void installGuide.triggerNativeInstall();
                } else {
                  installGuide.openGuide();
                }
              }}
            >
              <span className="m-cell-body">
                <span className="m-cell-title">{tr("添加到主屏幕", "Add to Home Screen")}</span>
              </span>
              <ChevronRightIcon />
            </button>
          )}
        </div>

        <button
          type="button"
          className="m-btn m-btn-danger-soft m-btn-block"
          onClick={() => setLogoutSheetOpen(true)}
        >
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

    </>
  );
}
