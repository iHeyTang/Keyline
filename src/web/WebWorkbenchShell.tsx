import { lazy, Suspense, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { WindowErrorBoundary } from "../app/WindowErrorBoundary";
import { cloudBridge, isDesktopWorkstationDevice } from "./cloud-bridge";
import { WebAuthGate } from "./WebAuthGate";

const AgentWorkspaceWindow = lazy(() =>
  import("../panels/AgentWorkspaceWindow").then(({ AgentWorkspaceWindow }) => ({
    default: AgentWorkspaceWindow,
  })),
);

export function WebWorkbenchShell() {
  const snap = useSyncExternalStore(cloudBridge.subscribeState, cloudBridge.getSnapshot);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [dismissedUpgradeBanner, setDismissedUpgradeBanner] = useState(false);

  const workstations = useMemo(
    () => snap.devices.filter(isDesktopWorkstationDevice),
    [snap.devices],
  );
  const onlineWorkstations = useMemo(
    () => workstations.filter((d) => d.online),
    [workstations],
  );
  const selectedDevice = useMemo(
    () => workstations.find((d) => d.deviceId === snap.selectedDeviceId) ?? null,
    [workstations, snap.selectedDeviceId],
  );

  // Sync mobile drawer open attribute onto root element for responsive sidebar drawer CSS
  useEffect(() => {
    document.documentElement.dataset.webNavOpen = mobileNavOpen ? "true" : "false";
    return () => {
      delete document.documentElement.dataset.webNavOpen;
    };
  }, [mobileNavOpen]);

  // Reset upgrade banner when switching workstations
  useEffect(() => {
    setDismissedUpgradeBanner(false);
  }, [snap.selectedDeviceId]);

  if (!snap.session) {
    return <WebAuthGate meta={snap.meta} kickedReason={snap.kickedReason} />;
  }

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await cloudBridge.refreshDevices();
    } finally {
      setRefreshing(false);
    }
  };

  const canMountWorkspace = Boolean(selectedDevice && snap.targetOnline && snap.wsStatus === "connected");
  const needsDesktopUpgrade = Boolean(
    selectedDevice
    && snap.targetOnline
    && selectedDevice.capabilities
    && selectedDevice.capabilities.supportsRpcTunnel !== true
    && !dismissedUpgradeBanner,
  );

  return (
    <div className="kl-web-shell">
      <header className="kl-web-hostbar" aria-label="官方云工作站状态栏">
        <div className="kl-web-hostbar-left">
          <button
            type="button"
            className="kl-web-menu-btn"
            aria-label={mobileNavOpen ? "关闭侧边栏" : "展开侧边栏"}
            aria-expanded={mobileNavOpen}
            onClick={() => {
              if (!mobileNavOpen && !document.querySelector(".pp-sidebar")) return;
              setMobileNavOpen((prev) => !prev);
            }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M2.5 4h11M2.5 8h11M2.5 12h11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>

          <a href="/" className="kl-web-hostbar-brand" title="返回 Keyline 官网">
            <img src="/icon.svg" alt="" className="kl-web-hostbar-icon" />
            <span>Keyline</span>
          </a>

          <span className="kl-web-hostbar-sep" aria-hidden="true">/</span>

          {workstations.length > 0 ? (
            <div className="kl-web-workstation-picker">
              <span
                className={`kl-web-dot ${snap.targetOnline ? "is-online" : "is-offline"}`}
                aria-hidden="true"
              />
              <select
                aria-label="切换在线电脑工作站"
                value={snap.selectedDeviceId || ""}
                onChange={(e) => {
                  if (e.target.value) cloudBridge.selectWorkstation(e.target.value);
                }}
              >
                {workstations.map((dev) => (
                  <option key={dev.deviceId} value={dev.deviceId}>
                    {dev.name} {dev.online ? "· 在线" : "· 离线"}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <span className="kl-web-hostbar-muted">
              {snap.wsStatus === "connecting" ? "正在连接官方云…" : "暂无在线电脑"}
            </span>
          )}

          <span
            className={`kl-web-ws-badge ${snap.wsStatus === "connected" ? "is-ok" : "is-warn"}`}
            title={`实时通道状态：${snap.wsStatus}`}
          >
            {snap.wsStatus === "connected"
              ? snap.targetOnline
                ? "实时同步"
                : "等待电脑上线"
              : snap.wsStatus === "reconnecting"
                ? "重连中…"
                : "连接中…"}
          </span>
        </div>

        <div className="kl-web-hostbar-right">
          <span className="kl-web-user-email" title={snap.session.user.email}>
            {snap.session.user.email}
          </span>
          <a href="/" className="kl-web-hostbar-link">
            官网
          </a>
          <button
            type="button"
            className="kl-web-hostbar-link"
            onClick={() => { void cloudBridge.logout(); }}
          >
            退出
          </button>
        </div>
      </header>

      {needsDesktopUpgrade && selectedDevice && (
        <div className="kl-web-notice-bar" role="status">
          <span>
            「{selectedDevice.name}」上运行的桌面端版本尚未开启 1:1 网页工作台隧道。请在电脑端 Keyline 顶部更新栏点击「立即平滑重启」完成升级，页面将自动接通全部事项与对话。
          </span>
          <button
            type="button"
            className="kl-web-notice-close"
            onClick={() => setDismissedUpgradeBanner(true)}
            aria-label="关闭提示"
          >
            ✕
          </button>
        </div>
      )}

      <div
        className="kl-web-stage"
        onClickCapture={(ev) => {
          if (!mobileNavOpen) return;
          const target = ev.target as HTMLElement | null;
          if (!target) return;
          if (target.closest(".pp-sidebar button, .pp-sidebar a")) {
            window.setTimeout(() => setMobileNavOpen(false), 60);
          }
        }}
      >
        {mobileNavOpen && (
          <div
            className="kl-web-mobile-backdrop"
            onClick={() => setMobileNavOpen(false)}
            aria-hidden="true"
          />
        )}

        {canMountWorkspace && selectedDevice ? (
          <WindowErrorBoundary key={selectedDevice.deviceId} windowLabel="agent-workspace">
            <Suspense
              fallback={
                <div className="kl-web-empty-stage">
                  <div className="kl-web-spinner" />
                  <p>正在加载「{selectedDevice.name}」的 Keyline 工作台…</p>
                </div>
              }
            >
              <AgentWorkspaceWindow key={selectedDevice.deviceId} />
            </Suspense>
          </WindowErrorBoundary>
        ) : (
          <div className="kl-web-empty-stage">
            <div className="kl-web-empty-card">
              <img src="/icon.svg" alt="Keyline" className="kl-web-empty-icon" />
              <h2>
                {snap.wsStatus === "connecting" || snap.wsStatus === "reconnecting"
                  ? "正在连接 Keyline 官方云…"
                  : onlineWorkstations.length === 0
                    ? "还没有在线的 Keyline 电脑"
                    : `「${selectedDevice?.name || "所选电脑"}」当前离线`}
              </h2>
              <p>
                {snap.wsStatus === "connecting" || snap.wsStatus === "reconnecting"
                  ? "正在建立加密实时隧道并同步你的在线电脑清单，请稍候。"
                  : "请在你主力电脑上打开 Keyline 桌面端并登录同一账号；电脑上线后，这里会自动载入 1:1 完整工作台（事项、进行中任务、伙伴、项目 Wiki 与审批）。"}
              </p>

              {workstations.length > 0 && (
                <div className="kl-web-device-list">
                  {workstations.map((dev) => (
                    <button
                      key={dev.deviceId}
                      type="button"
                      className={`kl-web-device-item ${dev.deviceId === snap.selectedDeviceId ? "is-selected" : ""}`}
                      onClick={() => cloudBridge.selectWorkstation(dev.deviceId)}
                    >
                      <span className={`kl-web-dot ${dev.online ? "is-online" : "is-offline"}`} />
                      <span className="kl-web-device-name">{dev.name}</span>
                      <span className="kl-web-device-meta">
                        {dev.platform} · {dev.online ? "在线" : "离线"}
                      </span>
                    </button>
                  ))}
                </div>
              )}

              <div className="kl-web-empty-actions">
                <button
                  type="button"
                  className="kl-web-btn-primary"
                  disabled={refreshing}
                  onClick={() => { void handleRefresh(); }}
                >
                  {refreshing ? "正在刷新…" : "刷新在线状态"}
                </button>
                <a href="/" className="kl-web-btn-secondary">
                  下载桌面端
                </a>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
