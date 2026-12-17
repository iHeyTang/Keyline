import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import {
  formatCloudRegionLabel,
  formatCloudWsStatusLabel,
  summarizeAvailableDeviceEngines,
  type CloudRemoteApprovalView,
  type CloudStatusSnapshotView,
} from "../shared/cloud-presentation";
import { SettingsGroup, SettingsRow } from "./controls";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function formatPlatformLabel(platform: string): string {
  const lower = platform.toLowerCase();
  if (lower === "darwin" || lower === "macos") return "macOS";
  if (lower === "win32" || lower === "windows") return "Windows";
  if (lower === "linux") return "Linux";
  return platform || "桌面端";
}

function formatRelativeTime(ts?: number): string {
  if (!ts) return "从未";
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 10) return "刚刚";
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return new Date(ts).toLocaleString();
}

function deriveAccountInitial(displayName?: string, email?: string): string {
  const raw = (displayName || email || "K").trim();
  return raw ? raw.slice(0, 1).toUpperCase() : "K";
}

export function AccountSettings({
  onOpenCloudSync,
}: {
  onOpenCloudSync?: () => void;
}) {
  const [cloudStatus, setCloudStatus] = useState<CloudStatusSnapshotView | null>(null);
  const [syncProvider, setSyncProvider] = useState<string>("none");
  const [busy, setBusy] = useState(false);
  const [kickingDeviceId, setKickingDeviceId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const [status, syncCfg] = await Promise.all([
        workspaceRpc<CloudStatusSnapshotView>("cloud_status_get", { refreshMeta: true, refreshDevices: true }),
        workspaceRpc<{ provider?: string }>("workspace_sync_config_get").catch(() => null),
      ]);
      setCloudStatus(status);
      if (syncCfg?.provider) setSyncProvider(syncCfg.provider);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "读取账号状态失败。");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let mounted = true;
    let dispose: UnlistenFn | undefined;
    void listen<CloudStatusSnapshotView>("cloud-state-update", ({ payload }) => {
      if (!mounted || !payload) return;
      setCloudStatus(payload);
    }).then((unlisten) => {
      if (mounted) dispose = unlisten;
      else unlisten();
    }).catch(() => {});
    return () => {
      mounted = false;
      dispose?.();
    };
  }, []);

  const handleRefreshDevices = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await workspaceRpc<{ status: CloudStatusSnapshotView }>("cloud_devices_refresh");
      if (res?.status) setCloudStatus(res.status);
      setNotice("已刷新在线设备状态。");
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "刷新设备列表失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleKickDevice = async (deviceId: string, deviceName: string) => {
    setKickingDeviceId(deviceId);
    setError("");
    setNotice("");
    try {
      const res = await workspaceRpc<{ status: CloudStatusSnapshotView }>("cloud_device_kick", { deviceId });
      if (res?.status) setCloudStatus(res.status);
      setNotice(`已下线设备「${deviceName}」。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "踢出设备失败。");
    } finally {
      setKickingDeviceId(null);
    }
  };

  const handleResolveRemoteApproval = async (
    ap: CloudRemoteApprovalView,
    status: "approved" | "rejected",
    chosenOptionId?: string,
  ) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await workspaceRpc<{ status: CloudStatusSnapshotView }>("cloud_approval_resolve", {
        approvalId: ap.approvalId,
        targetDeviceId: ap.requestDeviceId,
        status,
        ...(chosenOptionId ? { chosenOptionId } : {}),
      });
      if (res?.status) setCloudStatus(res.status);
      setNotice(status === "approved" ? `已远程批准「${ap.title}」。` : `已远程拒绝「${ap.title}」。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "处理异机审批失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await workspaceRpc<CloudStatusSnapshotView>("cloud_auth_logout");
      setCloudStatus(next);
      if (syncProvider === "keyline_cloud") {
        await workspaceRpc("workspace_sync_config_update", { config: { provider: "none" } }).catch(() => {});
        setSyncProvider("none");
      }
      setNotice("已退出 Keyline 账号，本机数据均完整保留。");
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "退出登录失败。");
    } finally {
      setBusy(false);
    }
  };

  const signedIn = Boolean(cloudStatus?.signedIn && cloudStatus.user);
  const onlinePeersCount = (cloudStatus?.devices ?? []).filter((d) => !d.isCurrentDevice && d.online).length;

  return (
    <div className="settings-page sync-page">
      {!signedIn ? (
        <SettingsGroup>
          <div className="account-welcome-card">
            <div className="account-welcome-head">
              <div className="account-avatar-badge is-guest" aria-hidden="true">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 21a8 8 0 0 0-16 0" />
                  <circle cx="12" cy="8" r="4" />
                </svg>
              </div>
              <div className="account-welcome-copy">
                <div className="account-welcome-title">登录统一的 Keyline 账号</div>
                <div className="account-welcome-sub">
                  一个账号作为所有官方云能力的底层身份，登录后即可按需开启云同步、同事工位远程协作、异机审批，以及后续的移动端与组织团队协作。
                </div>
              </div>
            </div>

            <div className="account-benefit-grid">
              <div className="account-benefit-item">
                <span className="account-benefit-title">多设备云同步</span>
                <span className="account-benefit-desc">伙伴、项目、Wiki、记忆与对话增量同步，三方合并防覆盖</span>
              </div>
              <div className="account-benefit-item">
                <span className="account-benefit-title">同事工位 & 异机审批</span>
                <span className="account-benefit-desc">远程派活给其他在线电脑、附件无感飞传与跨机审批拍板</span>
              </div>
              <div className="account-benefit-item">
                <span className="account-benefit-title">移动端 & 组织协作</span>
                <span className="account-benefit-desc">统一账号体系平滑衔接后续手机端遥控与多人团队协作</span>
              </div>
            </div>

            <div className="account-welcome-actions">
              <Button
                variant="filled"
                size="small"
                onClick={() => openKeylineAccountAuthModal({
                  initialView: "login",
                  onSuccess: (next) => {
                    setCloudStatus(next);
                    setNotice(`欢迎回来，${next.user?.displayName || next.user?.email || "Keyline 用户"}。`);
                    void load();
                  },
                })}
              >
                登录 Keyline 账号
              </Button>
              <Button
                variant="capsule"
                size="small"
                onClick={() => openKeylineAccountAuthModal({
                  initialView: "register",
                  onSuccess: (next) => {
                    setCloudStatus(next);
                    setNotice(`账号已创建并登录（${next.user?.email ?? ""}）。`);
                    void load();
                  },
                })}
              >
                创建新账号
              </Button>
            </div>
          </div>
        </SettingsGroup>
      ) : (
        <>
          <SettingsGroup>
            <div className="sync-hero">
              <div className="sync-hero-main">
                <div className="account-avatar-badge is-signed-in" aria-hidden="true">
                  {deriveAccountInitial(cloudStatus?.user?.displayName, cloudStatus?.user?.email)}
                </div>
                <div className="sync-hero-copy">
                  <div className="sync-hero-title-row">
                    <span className="sync-hero-title">
                      {cloudStatus?.user?.displayName || cloudStatus?.user?.email}
                    </span>
                    <span className="sync-pill is-accent">
                      {formatCloudRegionLabel(cloudStatus?.user?.region)}
                    </span>
                    <span className={`sync-dot-pill ${cloudStatus?.wsStatus === "connected" ? "is-ok" : "is-idle"}`}>
                      <span className="sync-dot" aria-hidden="true" />
                      {formatCloudWsStatusLabel(cloudStatus?.wsStatus ?? "disconnected")}
                    </span>
                  </div>
                  <div className="sync-hero-sub">
                    {cloudStatus?.user?.email} · 当前设备「{cloudStatus?.deviceName}」
                  </div>
                </div>
              </div>
              <div className="sync-hero-actions">
                <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleRefreshDevices()}>
                  刷新状态
                </Button>
                <Button variant="text" size="small" disabled={busy} onClick={() => void handleLogout()}>
                  退出登录
                </Button>
              </div>
            </div>
          </SettingsGroup>

          <SettingsGroup title="已连通的云能力">
            <SettingsRow
              label="多设备云同步"
              description={
                syncProvider === "keyline_cloud"
                  ? "当前已开启 Keyline 官方云同步，数据实时在多台设备间增量对齐。"
                  : "账号已就绪，前往云同步页面可一键开启或切换为官方云同步。"
              }
            >
              <div className="sync-inline-controls">
                <span className={`sync-pill ${syncProvider === "keyline_cloud" ? "is-green" : "is-idle"}`}>
                  {syncProvider === "keyline_cloud" ? "官方云已开启" : "未设为官方云"}
                </span>
                {onOpenCloudSync && (
                  <Button variant="capsule" size="small" onClick={onOpenCloudSync}>
                    云同步设置
                  </Button>
                )}
              </div>
            </SettingsRow>
            <SettingsRow
              label="同事工位与异机协同"
              description="通过实时加密通道查看其他在线电脑的可用引擎、远程派活、飞传附件与异机审批。"
            >
              <span className={`sync-pill ${onlinePeersCount > 0 ? "is-green" : "is-idle"}`}>
                {onlinePeersCount > 0 ? `${onlinePeersCount} 台在线同事工位` : "暂无其他在线设备"}
              </span>
            </SettingsRow>
            <SettingsRow
              label="移动端与多人组织协作"
              description="后续移动端遥控与多人共享工作区将直接沿用当前 Keyline 账号体系。"
            >
              <span className="sync-pill is-idle">敬请期待</span>
            </SettingsRow>
          </SettingsGroup>

          {(cloudStatus?.devices?.length ?? 0) > 0 && (
            <SettingsGroup title={`已登录设备与同事工位（${cloudStatus!.devices.length}）`}>
              {cloudStatus!.devices.map((dev) => {
                const engines = summarizeAvailableDeviceEngines(dev);
                return (
                  <SettingsRow
                    key={dev.deviceId}
                    label={
                      <span className="sync-device-label">
                        <span className={`sync-dot-pill ${dev.online ? "is-ok" : "is-idle"}`}>
                          <span className="sync-dot" aria-hidden="true" />
                          {dev.online ? "在线" : "离线"}
                        </span>
                        <span>{dev.name}</span>
                        {dev.isCurrentDevice && <span className="sync-pill is-accent">本机</span>}
                      </span>
                    }
                    description={[
                      `${formatPlatformLabel(dev.platform)}${dev.arch ? ` (${dev.arch})` : ""}`,
                      engines.length > 0 ? `引擎：${engines.join(" / ")}` : "未检测到外部 CLI",
                      `最近活跃：${formatRelativeTime(dev.lastSeenAt)}`,
                    ].join(" · ")}
                  >
                    {!dev.isCurrentDevice && (
                      <Button
                        variant="text"
                        size="small"
                        disabled={kickingDeviceId === dev.deviceId}
                        onClick={() => void handleKickDevice(dev.deviceId, dev.name)}
                      >
                        {kickingDeviceId === dev.deviceId ? "下线中…" : "下线设备"}
                      </Button>
                    )}
                  </SettingsRow>
                );
              })}
            </SettingsGroup>
          )}

          {(cloudStatus?.remotePendingApprovals?.length ?? 0) > 0 && (
            <SettingsGroup title={`异机待办审批（${cloudStatus!.remotePendingApprovals.length}）`}>
              {cloudStatus!.remotePendingApprovals.map((ap) => (
                <SettingsRow
                  key={ap.approvalId}
                  label={
                    <span className="sync-device-label">
                      <span className="sync-pill is-warm">来自「{ap.requestDeviceName}」</span>
                      <span>{ap.title}</span>
                    </span>
                  }
                  description={ap.summary || "远端工位等待你的确认后继续执行。"}
                >
                  {ap.actionKind === "secret_input" ? (
                    <span className="sync-pill is-idle">机密项仅限发起本机录入</span>
                  ) : (
                    <div className="sync-inline-controls">
                      <Button
                        variant="filled"
                        size="small"
                        disabled={busy}
                        onClick={() => void handleResolveRemoteApproval(ap, "approved", ap.options?.[0]?.id)}
                      >
                        批准
                      </Button>
                      <Button
                        variant="capsule"
                        size="small"
                        disabled={busy}
                        onClick={() => void handleResolveRemoteApproval(ap, "rejected", "cancel")}
                      >
                        拒绝
                      </Button>
                    </div>
                  )}
                </SettingsRow>
              ))}
            </SettingsGroup>
          )}
        </>
      )}

      {notice && <p className="settings-note" role="status">{notice}</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </div>
  );
}
