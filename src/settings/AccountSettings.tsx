import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { useNotice } from "../shared/FloatingNotice";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import {
  pickRemoteApproveOptionId,
  pickRemoteRejectOptionId,
} from "../shared/approval-presentation";
import {
  formatCloudRegionLabel,
  formatCloudWsStatusLabel,
  otherComputers,
  summarizeAvailableDeviceEngines,
  type CloudRemoteApprovalView,
  type CloudStatusSnapshotView,
} from "../shared/cloud-presentation";
import { SettingsGroup, SettingsRow } from "./controls";
import { getIntlLocale, tr as trCurrent, useI18n } from "../shared/i18n";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function formatPlatformLabel(platform: string): string {
  const lower = platform.toLowerCase();
  if (lower === "darwin" || lower === "macos") return "macOS";
  if (lower === "win32" || lower === "windows") return "Windows";
  if (lower === "linux") return "Linux";
  return platform || trCurrent("桌面端", "Desktop");
}

function formatRelativeTime(ts?: number): string {
  if (!ts) return trCurrent("从未", "Never");
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 10) return trCurrent("刚刚", "Just now");
  if (diffSec < 60) return trCurrent("{n} 秒前", "{n}s ago", { n: diffSec });
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return trCurrent("{n} 分钟前", "{n}m ago", { n: diffMin });
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return trCurrent("{n} 小时前", "{n}h ago", { n: diffHr });
  return new Date(ts).toLocaleString(getIntlLocale());
}

function deriveAccountInitial(displayName?: string, email?: string): string {
  const raw = (displayName || email || "K").trim();
  return raw ? raw.slice(0, 1).toUpperCase() : "K";
}

export function AccountSettings({
  onOpenBackup,
}: {
  onOpenBackup?: () => void;
}) {
  const { tr } = useI18n();
  const [cloudStatus, setCloudStatus] = useState<CloudStatusSnapshotView | null>(null);
  const [busy, setBusy] = useState(false);
  const [kickingDeviceId, setKickingDeviceId] = useState<string | null>(null);
  const showNotice = useNotice();
  const setError = useNotice("error");

  const load = useCallback(async () => {
    try {
      const status = await workspaceRpc<CloudStatusSnapshotView>("cloud_status_get", { refreshMeta: true, refreshDevices: true });
      setCloudStatus(status);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : trCurrent("读取账号状态失败。", "Failed to load account status."));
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
    showNotice("");
    try {
      const res = await workspaceRpc<{ status: CloudStatusSnapshotView }>("cloud_devices_refresh");
      if (res?.status) setCloudStatus(res.status);
      showNotice(tr("已刷新在线设备状态。", "Refreshed online device status."));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("刷新设备列表失败。", "Failed to refresh device list."));
    } finally {
      setBusy(false);
    }
  };

  const handleKickDevice = async (deviceId: string, deviceName: string) => {
    setKickingDeviceId(deviceId);
    setError("");
    showNotice("");
    try {
      const res = await workspaceRpc<{ status: CloudStatusSnapshotView }>("cloud_device_kick", { deviceId });
      if (res?.status) setCloudStatus(res.status);
      showNotice(tr("已下线设备「{deviceName}」。", "Signed out device \"{deviceName}\".", { deviceName }));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("踢出设备失败。", "Failed to sign out device."));
    } finally {
      setKickingDeviceId(null);
    }
  };

  const handleResolveRemoteApproval = async (
    ap: CloudRemoteApprovalView,
    status: "approved" | "rejected",
    chosenOptionId?: string,
  ) => {
    const resolvedApprovalId = (ap.approvalId || (ap as { id?: string }).id || "").trim();
    if (!resolvedApprovalId) return;
    setBusy(true);
    setError("");
    showNotice("");
    try {
      const res = await workspaceRpc<{ status?: CloudStatusSnapshotView }>("cloud_approval_resolve", {
        approvalId: resolvedApprovalId,
        targetDeviceId: ap.requestDeviceId,
        status,
        ...(chosenOptionId ? { chosenOptionId } : {}),
      });
      if (res?.status && typeof res.status === "object" && "signedIn" in res.status) {
        setCloudStatus(res.status);
      }
      showNotice(
        status === "approved"
          ? tr("已远程批准「{title}」。", "Remotely approved \"{title}\".", { title: ap.title })
          : tr("已远程拒绝「{title}」。", "Remotely rejected \"{title}\".", { title: ap.title }),
      );
    } catch (failure) {
      setError(
        failure instanceof Error && failure.message
          ? failure.message
          : typeof failure === "string"
            ? failure
            : tr("处理异机审批失败。", "Failed to process remote approval."),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    setBusy(true);
    setError("");
    showNotice("");
    try {
      const next = await workspaceRpc<CloudStatusSnapshotView>("cloud_auth_logout");
      setCloudStatus(next);
      showNotice(tr("已退出 Keyline 账号，本机数据均完整保留。", "Signed out of your Keyline account. All local data remains intact."));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("退出登录失败。", "Failed to sign out."));
    } finally {
      setBusy(false);
    }
  };

  const signedIn = Boolean(cloudStatus?.signedIn && cloudStatus.user);
  const computers = cloudStatus ? otherComputers(cloudStatus) : [];
  const onlinePeersCount = computers.filter(d => d.online).length;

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
                <div className="account-welcome-title">{tr("登录 Keyline", "Sign in to Keyline")}</div>
                <div className="account-welcome-sub">
                  {tr(
                    "登录后可使用 Keyline AI、连接自己的设备或加入团队。本机使用和备份无需登录。",
                    "Use Keyline AI, connect your devices or join a team. Local work and backups do not require an account.",
                  )}
                </div>
              </div>
            </div>

            <div className="account-benefit-grid">
              <div className="account-benefit-item">
                <span className="account-benefit-title">{tr("我的设备", "My Devices")}</span>
                <span className="account-benefit-desc">
                  {tr(
                    "从手机或另一台电脑访问在线电脑，在原电脑上继续工作。",
                    "Connect from a phone or another computer to keep working on the original computer while it is online.",
                  )}
                </span>
              </div>
              <div className="account-benefit-item">
                <span className="account-benefit-title">{tr("异机审批", "Remote Approvals")}</span>
                <span className="account-benefit-desc">
                  {tr(
                    "在其他已登录设备上批准或拒绝任务请求。",
                    "Approve or reject requests from another signed-in device.",
                  )}
                </span>
              </div>
              <div className="account-benefit-item">
                <span className="account-benefit-title">{tr("团队协作", "Team Collaboration")}</span>
                <span className="account-benefit-desc">
                  {tr(
                    "接受邀请后，使用团队共享的资源。",
                    "Accept an invitation to access shared team resources.",
                  )}
                </span>
              </div>
            </div>

            <div className="account-welcome-actions">
              <Button
                variant="filled"
                size="small"
                onClick={() => openKeylineAccountAuthModal({
                  onSuccess: (next) => {
                    setCloudStatus(next);
                    showNotice(
                      tr("欢迎使用 Keyline，{name}。", "Welcome to Keyline, {name}.", {
                        name: next.user?.displayName || next.user?.email || trCurrent("Keyline 用户", "Keyline User"),
                      }),
                    );
                    void load();
                  },
                })}
              >
                {tr("登录 / 注册 Keyline 账号", "Sign In / Sign Up")}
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
                    {cloudStatus?.user?.email} · {tr("当前设备「{deviceName}」", "This device \"{deviceName}\"", { deviceName: cloudStatus?.deviceName ?? "" })}
                  </div>
                </div>
              </div>
              <div className="sync-hero-actions">
                <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleRefreshDevices()}>
                  {tr("刷新状态", "Refresh")}
                </Button>
                <Button variant="text" size="small" disabled={busy} onClick={() => void handleLogout()}>
                  {tr("退出登录", "Sign Out")}
                </Button>
              </div>
            </div>
          </SettingsGroup>

          <SettingsGroup title={tr("我的设备", "My Devices")}>
            <SettingsRow
              label={tr("远程访问", "Remote Access")}
              description={tr(
                "任务在原电脑上运行，请保持它在线并打开 Keyline。离线时只能查看已上传的记录。",
                "Tasks run on the original computer. Keep it online with Keyline open. Only previously uploaded records are available offline.",
              )}
            >
              <span className={`sync-pill ${onlinePeersCount > 0 ? "is-green" : "is-idle"}`}>
                {onlinePeersCount > 0
                  ? tr(
                    "{count} 台电脑在线",
                    onlinePeersCount === 1 ? "{count} online workstation" : "{count} online workstations",
                    { count: onlinePeersCount },
                  )
                  : tr("暂无其他在线电脑", "No other online computers")}
              </span>
            </SettingsRow>
            {isTauri() && typeof cloudStatus?.projectionEnabled === "boolean" && (
              <SettingsRow label={tr("自动上传近期记录", "Upload recent activity automatically")}
                description={tr(
                  "将本机伙伴、任务、近期消息和执行记录上传到自己的账号，方便离线查看。关闭后保留已上传的记录。",
                  "Upload partners, tasks, recent messages and run history to your account so you can view them while this computer is offline. Turning this off keeps previous uploads.",
                )}>
                <Button variant="glass" size="small" disabled={busy} onClick={async () => {
                  setBusy(true);
                  try {
                    const next = await workspaceRpc<CloudStatusSnapshotView>("cloud_projection_set", {
                      userId: cloudStatus.user?.id, serverUrl: cloudStatus.serverUrl, enabled: !cloudStatus.projectionEnabled,
                    });
                    setCloudStatus(next);
                  } catch (e) { setError(String(e)); }
                  finally { setBusy(false); }
                }}>
                  {cloudStatus.projectionEnabled ? tr("关闭自动上传", "Stop uploads") : tr("开启自动上传", "Enable uploads")}
                </Button>
              </SettingsRow>
            )}
            {onOpenBackup && (
              <SettingsRow label={tr("换用新电脑", "Move to a new computer")}
                description={tr(
                  "在原电脑上导出备份，再到新电脑上导入。请单独迁移项目文件和配置执行引擎。",
                  "Export a backup on the original computer and import it on the new one. Transfer project files and set up runtimes separately.",
                )}>
                <Button variant="capsule" size="small" onClick={onOpenBackup}>
                  {tr("备份与恢复", "Backup & Restore")}
                </Button>
              </SettingsRow>
            )}
          </SettingsGroup>

          {(cloudStatus?.devices?.length ?? 0) > 0 && (
            <SettingsGroup
              title={tr("已登录设备（{count}）", "Signed-In Devices & Workstations ({count})", {
                count: cloudStatus!.devices.length,
              })}
            >
              {cloudStatus!.devices.map((dev) => {
                const engines = summarizeAvailableDeviceEngines(dev);
                const isCurrent = dev.isCurrentDevice || dev.deviceId === cloudStatus?.deviceId;
                const canVisit = isTauri() && computers.some(computer => computer.deviceId === dev.deviceId);
                return (
                  <SettingsRow
                    key={dev.deviceId}
                    label={
                      <span className="sync-device-label">
                        <span className={`sync-dot-pill ${dev.online ? "is-ok" : "is-idle"}`}>
                          <span className="sync-dot" aria-hidden="true" />
                          {dev.online ? tr("在线", "Online") : tr("离线", "Offline")}
                        </span>
                        <span>{dev.name}</span>
                        {isCurrent && <span className="sync-pill is-accent">{tr("本机", "This Device")}</span>}
                      </span>
                    }
                    description={[
                      `${formatPlatformLabel(dev.platform)}${dev.arch ? ` (${dev.arch})` : ""}`,
                      engines.length > 0
                        ? tr("引擎：{engines}", "Runtimes: {engines}", { engines: engines.join(" / ") })
                        : null,
                      tr("最近活跃：{time}", "Last active: {time}", { time: formatRelativeTime(dev.lastSeenAt) }),
                    ].filter(Boolean).join(" · ")}
                  >
                    {!isCurrent && (
                      <div className="sync-inline-controls">
                        {canVisit && (
                          <Button variant="capsule" size="small"
                            disabled={kickingDeviceId === dev.deviceId}
                            onClick={() => window.dispatchEvent(new CustomEvent("keyline:open-remote-workspace", {
                              detail: { deviceId: dev.deviceId },
                            }))}
                          >
                            {dev.online ? tr("远程访问", "Remote Access") : tr("查看离线记录", "View Offline Records")}
                          </Button>
                        )}
                        <Button
                          variant="text"
                          size="small"
                          disabled={kickingDeviceId === dev.deviceId}
                          onClick={() => void handleKickDevice(dev.deviceId, dev.name)}
                        >
                          {kickingDeviceId === dev.deviceId ? tr("下线中…", "Signing out…") : tr("下线设备", "Sign Out Device")}
                        </Button>
                      </div>
                    )}
                  </SettingsRow>
                );
              })}
            </SettingsGroup>
          )}

          {(cloudStatus?.remotePendingApprovals?.length ?? 0) > 0 && (
            <SettingsGroup
              title={tr("异机待办审批（{count}）", "Pending Remote Approvals ({count})", {
                count: cloudStatus!.remotePendingApprovals.length,
              })}
            >
              {cloudStatus!.remotePendingApprovals.map((ap) => (
                <SettingsRow
                  key={ap.approvalId}
                  label={
                    <span className="sync-device-label">
                      <span className="sync-pill is-warm">
                        {tr("来自「{deviceName}」", "From \"{deviceName}\"", { deviceName: ap.requestDeviceName })}
                      </span>
                      <span>{ap.title}</span>
                    </span>
                  }
                  description={ap.summary || tr("远端工位等待你的确认后继续执行。", "Remote workstation is waiting for your confirmation to continue.")}
                >
                  {ap.actionKind === "secret_input" ? (
                    <span className="sync-pill is-idle">{tr("机密项仅限发起本机录入", "Secrets must be entered on the originating device")}</span>
                  ) : (
                    <div className="sync-inline-controls">
                      <Button
                        variant="filled"
                        size="small"
                        disabled={busy}
                        onClick={() => void handleResolveRemoteApproval(ap, "approved", pickRemoteApproveOptionId(ap.options))}
                      >
                        {tr("批准", "Approve")}
                      </Button>
                      <Button
                        variant="capsule"
                        size="small"
                        disabled={busy}
                        onClick={() => void handleResolveRemoteApproval(ap, "rejected", pickRemoteRejectOptionId(ap.options))}
                      >
                        {tr("拒绝", "Reject")}
                      </Button>
                    </div>
                  )}
                </SettingsRow>
              ))}
            </SettingsGroup>
          )}
        </>
      )}

    </div>
  );
}
