import { useState } from "react";
import { formatCloudRegionLabel, formatCloudWsStatusLabel, summarizeAvailableDeviceEngines } from "../../shared/cloud-presentation.ts";
import { useI18n, type LocalePreference } from "../../shared/i18n.ts";
import { setActiveThemeId, setAppearanceMode, useThemeSettings } from "../../shared/theme-runtime.ts";
import type { AppearanceMode } from "../../shared/theme-system.ts";
import type { CloudDevice } from "../cloud-bridge.ts";
import {
  formatMobileTime,
  formatPlatformLabel,
} from "./mobile-helpers.ts";
import {
  MobileHandoffSheet,
  type MobilePwaInstallGuideState,
} from "./MobileInstallGuide.tsx";
import {
  ChevronRightIcon,
  ComputerIcon,
  MobileBottomSheet,
  MobileNavBar,
  MobileUserAvatar,
  RefreshIcon,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function MobileMeTab({
  store,
  installGuide,
  onOpenOrgSwitcher,
}: {
  store: MobileWorkspaceStore;
  installGuide: MobilePwaInstallGuideState;
  onOpenOrgSwitcher: () => void;
}) {
  const { tr, preference, setPreference } = useI18n();
  const themeSnap = useThemeSettings();
  const [logoutSheetOpen, setLogoutSheetOpen] = useState(false);
  const [handoffSheetOpen, setHandoffSheetOpen] = useState(false);
  const [kickTarget, setKickTarget] = useState<CloudDevice | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  const session = store.bridge.session;
  const wsStatus = store.bridge.wsStatus;

  const handleConfirmLogout = async () => {
    setBusyAction(true);
    try {
      await store.logout();
    } finally {
      setBusyAction(false);
      setLogoutSheetOpen(false);
    }
  };

  const handleConfirmKick = async () => {
    if (!kickTarget) return;
    setBusyAction(true);
    try {
      await store.kickDevice(kickTarget);
      setKickTarget(null);
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("下线设备失败", "Failed to sign out device"),
        "error",
      );
    } finally {
      setBusyAction(false);
    }
  };

  const appearanceOptions: Array<{ id: AppearanceMode; label: string }> = [
    { id: "system", label: tr("跟随系统", "Auto") },
    { id: "light", label: tr("浅色", "Light") },
    { id: "dark", label: tr("深色", "Dark") },
  ];

  const localeOptions: Array<{ id: LocalePreference; label: string }> = [
    { id: "system", label: tr("跟随系统", "Auto") },
    { id: "zh-CN", label: "中文" },
    { id: "en-US", label: "English" },
  ];

  return (
    <>
      <MobileNavBar
        title={tr("我的", "Me")}
        right={
          <button
            type="button"
            className="m-nav-icon-btn"
            aria-label={tr("刷新设备状态", "Refresh devices")}
            onClick={() => { void store.refreshDevices(); }}
          >
            <RefreshIcon spinning={store.refreshing} />
          </button>
        }
      />

      <div className="m-tab-pad">
        {/* Account Hero Card */}
        {session && (
          <div className="m-card m-profile-card">
            <MobileUserAvatar name={session.user.displayName || session.user.email} />
            <div className="m-profile-info">
              <div className="m-profile-name">
                {session.user.displayName || session.user.email}
              </div>
              <div className="m-profile-email">{session.user.email}</div>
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

          {/* Active Workspace / Organization */}
          <div className="m-section-head">
            <span>{tr("工作空间", "Workspace")}</span>
          </div>
          <div className="m-list-group">
            <button type="button" className="m-list-cell" onClick={onOpenOrgSwitcher}>
              <span
                className="m-org-dot"
                style={{
                  width: 10,
                  height: 10,
                  background: store.activeOrg?.color || "var(--m-text)",
                }}
              />
              <div className="m-cell-body">
                <span className="m-cell-title">
                  {store.activeOrg?.name || (store.loading ? tr("正在同步工作空间…", "Syncing workspace…") : tr("默认工作空间", "Default Workspace"))}
                </span>
                <span className="m-cell-sub">
                  {store.loading && !store.activeOrg
                    ? tr("正在拉取伙伴与任务列表", "Loading Partners and Tasks")
                    : tr("{agents} 位伙伴 · {tasks} 项任务", "{agents} Partners · {tasks} Tasks", {
                        agents: store.agents.filter((a) => !a.archived).length,
                        tasks: store.matters.length,
                      })}
                </span>
              </div>
              <span className="m-cell-value">{tr("切换", "Switch")}</span>
              <ChevronRightIcon />
            </button>
          </div>

          {/* Desktop Workstations */}
          <div className="m-section-head">
            <span>
              {tr("电脑工位 ({online}/{total})", "Workstations ({online}/{total})", {
                online: store.onlineWorkstations.length,
                total: store.workstations.length,
              })}
            </span>
          </div>
          <div className="m-list-group">
            {store.workstations.length === 0 ? (
              <div className="m-list-cell is-static">
                <ComputerIcon />
                <div className="m-cell-body">
                  <span className="m-cell-title">{tr("尚未绑定电脑工位", "No Desktop Connected")}</span>
                  <span className="m-cell-sub" style={{ whiteSpace: "normal" }}>
                    {tr(
                      "在 Mac 或 Windows 打开 Keyline 并登录同一邮箱后，电脑将自动出现在这里。",
                      "Open Keyline Desktop on Mac or Windows and sign in with the same email.",
                    )}
                  </span>
                </div>
              </div>
            ) : (
              store.workstations.map((dev) => {
                const engines = summarizeAvailableDeviceEngines(dev as never);
                const agentCount = dev.capabilities?.agents?.length ?? 0;
                return (
                  <div key={dev.deviceId} className="m-list-cell is-static" style={{ alignItems: "flex-start" }}>
                    <span
                      className={`m-live-dot${dev.online ? "" : " is-off"}`}
                      style={{ marginTop: 7 }}
                    />
                    <div className="m-cell-body">
                      <div className="m-cell-top">
                        <span className="m-cell-title">{dev.name}</span>
                        <span className={`m-pill ${dev.online ? "is-ok" : "is-muted"}`}>
                          {dev.online ? tr("在线", "Online") : tr("离线", "Offline")}
                        </span>
                      </div>
                      <span className="m-cell-sub">
                        {formatPlatformLabel(dev.platform)}
                        {agentCount > 0 ? ` · ${tr("{n} 位伙伴", "{n} Partners", { n: agentCount })}` : ""}
                        {!dev.online && dev.lastSeenAt ? ` · ${formatMobileTime(dev.lastSeenAt)}` : ""}
                      </span>
                      {engines.length > 0 && (
                        <div className="m-engine-chips">
                          {engines.map((eng) => (
                            <span key={eng} className="m-engine-chip">{eng}</span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Other Web / Mobile Sessions */}
          {store.otherDevices.length > 0 && (
            <>
              <div className="m-section-head">
                <span>{tr("登录会话 ({n})", "Active Sessions ({n})", { n: store.otherDevices.length })}</span>
                <button
                  type="button"
                  className="m-text-link-btn"
                  onClick={() => setHandoffSheetOpen(true)}
                >
                  {tr("60 秒同步到新端", "60s Sync Code")}
                </button>
              </div>
              <div className="m-list-group">
                {store.otherDevices.map((dev) => (
                  <div key={dev.deviceId} className="m-list-cell is-static">
                    <div className="m-cell-body">
                      <div className="m-cell-top">
                        <span className="m-cell-title">{dev.name}</span>
                        {dev.isCurrentDevice ? (
                          <span className="m-pill is-muted">{tr("当前设备", "This Device")}</span>
                        ) : (
                          <button
                            type="button"
                            className="m-btn m-btn-danger-soft m-btn-sm"
                            onClick={() => setKickTarget(dev)}
                          >
                            {tr("下线", "Sign Out")}
                          </button>
                        )}
                      </div>
                      <span className="m-cell-sub">
                        {formatPlatformLabel(dev.platform)} · {dev.online ? tr("在线", "Active") : formatMobileTime(dev.lastSeenAt)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {/* Appearance & Language */}
          <div className="m-section-head">
            <span>{tr("外观与语言", "Appearance & Language")}</span>
          </div>
          <div className="m-card" style={{ display: "flex", flexDirection: "column" }}>
            <div style={{ padding: "14px 16px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
              <span className="m-field-label">{tr("外观模式", "Appearance")}</span>
              <div className="m-segmented">
                {appearanceOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`m-seg-btn${themeSnap.settings.appearanceMode === opt.id ? " is-active" : ""}`}
                    onClick={() => { void setAppearanceMode(opt.id); }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {themeSnap.allThemes.length > 1 && (
              <>
                <div style={{ padding: "6px 16px 6px" }}>
                  <span className="m-field-label">{tr("主题色", "Theme")}</span>
                </div>
                <div className="m-theme-strip">
                  {themeSnap.allThemes.map((t) => {
                    const palette = themeSnap.resolvedAppearance === "dark" ? t.dark : t.light;
                    const dotColor = palette.accent === "system" ? "#007aff" : palette.accent;
                    const active = themeSnap.activeTheme.id === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        className={`m-theme-swatch${active ? " is-active" : ""}`}
                        onClick={() => { void setActiveThemeId(t.id); }}
                      >
                        <span className="m-theme-dot" style={{ background: dotColor }} />
                        <span className="m-theme-name">{t.name}</span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            <div style={{ padding: "8px 16px 14px", borderTop: "0.5px solid var(--m-border)", display: "flex", flexDirection: "column", gap: 8 }}>
              <span className="m-field-label">{tr("界面语言", "Language")}</span>
              <div className="m-segmented">
                {localeOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`m-seg-btn${preference === opt.id ? " is-active" : ""}`}
                    onClick={() => { void setPreference(opt.id); }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* PWA Add to Home Screen & Handoff Card */}
          {!installGuide.isStandalone && (
            <button
              type="button"
              className="m-pwa-card is-interactive"
              onClick={() => {
                if (installGuide.canNativeInstall) {
                  void installGuide.triggerNativeInstall();
                } else {
                  installGuide.openGuide();
                }
              }}
            >
              <div className="m-pwa-card-body">
                <strong>
                  {installGuide.canNativeInstall
                    ? tr("添加到手机桌面（推荐）", "Add to Home Screen")
                    : tr("添加到桌面并同步登录（推荐）", "Add to Home Screen & Sync Login")}
                </strong>
                <p>
                  {installGuide.canNativeInstall
                    ? tr(
                        "一键将 Keyline 安装到手机桌面，全屏免地址栏启动。",
                        "Install Keyline to your Home Screen in one tap for a full-screen experience.",
                      )
                    : tr(
                        "生成 60 秒一次性口令，添加到主屏幕后免收验证码直接登录。",
                        "Generate a 60s sync code so you can sign in on your Home Screen app without a new email OTP.",
                      )}
                </p>
              </div>
              <ChevronRightIcon />
            </button>
          )}

          {/* Sign Out */}
          <button
            type="button"
            className="m-btn m-btn-danger-soft m-btn-block"
            onClick={() => setLogoutSheetOpen(true)}
          >
            {tr("退出当前账号", "Sign Out")}
          </button>
      </div>

      {/* 60s Cross-Device Sync Code Sheet */}
      <MobileHandoffSheet
        open={handoffSheetOpen}
        onClose={() => setHandoffSheetOpen(false)}
        onToast={store.showToast}
      />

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

      {/* Confirm Kick Device Sheet */}
      <MobileBottomSheet
        open={Boolean(kickTarget)}
        title={tr("下线该设备？", "Sign Out Device?")}
        onClose={() => setKickTarget(null)}
      >
        <p style={{ margin: 0, fontSize: 14, color: "var(--m-text-2)", lineHeight: 1.5 }}>
          {tr("将强制下线「{name}」，该设备需重新验证登录。", "“{name}” will be signed out and must sign in again.", {
            name: kickTarget?.name ?? "",
          })}
        </p>
        <button
          type="button"
          className="m-btn m-btn-danger m-btn-block"
          disabled={busyAction}
          onClick={() => { void handleConfirmKick(); }}
        >
          {busyAction ? <span className="m-spinner is-sm" /> : tr("确认下线", "Sign Out Device")}
        </button>
        <button
          type="button"
          className="m-btn m-btn-secondary m-btn-block"
          onClick={() => setKickTarget(null)}
        >
          {tr("取消", "Cancel")}
        </button>
      </MobileBottomSheet>
    </>
  );
}
