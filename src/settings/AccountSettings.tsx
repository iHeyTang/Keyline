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
  onOpenCloudSync,
}: {
  onOpenCloudSync?: () => void;
}) {
  const { tr } = useI18n();
  const [cloudStatus, setCloudStatus] = useState<CloudStatusSnapshotView | null>(null);
  const [syncProvider, setSyncProvider] = useState<string>("none");
  const [busy, setBusy] = useState(false);
  const [kickingDeviceId, setKickingDeviceId] = useState<string | null>(null);
  const showNotice = useNotice();
  const setError = useNotice("error");

  const load = useCallback(async () => {
    try {
      const [status, syncCfg] = await Promise.all([
        workspaceRpc<CloudStatusSnapshotView>("cloud_status_get", { refreshMeta: true, refreshDevices: true }),
        workspaceRpc<{ provider?: string }>("workspace_sync_config_get").catch(() => null),
      ]);
      setCloudStatus(status);
      if (syncCfg?.provider) setSyncProvider(syncCfg.provider);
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
      if (syncProvider === "keyline_cloud") {
        await workspaceRpc("workspace_sync_config_update", { config: { provider: "none" } }).catch(() => {});
        setSyncProvider("none");
      }
      showNotice(tr("已退出 Keyline 账号，本机数据均完整保留。", "Signed out of your Keyline account. All local data remains intact."));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("退出登录失败。", "Failed to sign out."));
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
                <div className="account-welcome-title">{tr("登录 Keyline", "Sign in to Keyline")}</div>
                <div className="account-welcome-sub">
                  {tr(
                    "登录后可使用 Keyline AI、连接自己的设备或加入团队。云工作台自动上传和双向同步可分别开启。",
                    "Use Keyline AI, connect your devices or join a team. Automatic uploads and two-way sync are separate options.",
                  )}
                </div>
              </div>
            </div>

            <div className="account-benefit-grid">
              <div className="account-benefit-item">
                <span className="account-benefit-title">{tr("多设备云同步", "Multi-Device Cloud Sync")}</span>
                <span className="account-benefit-desc">
                  {tr(
                    "伙伴、项目、Wiki、记忆与对话增量同步，三方合并防覆盖",
                    "Incremental sync for Partners, projects, Wiki, memory, and conversations with 3-way merge protection",
                  )}
                </span>
              </div>
              <div className="account-benefit-item">
                <span className="account-benefit-title">{tr("我的设备与异机审批", "Remote Workstations & Approvals")}</span>
                <span className="account-benefit-desc">
                  {tr(
                    "远程派活给其他在线电脑、附件无感飞传与跨机审批拍板",
                    "Dispatch tasks to other online computers, seamlessly transfer attachments, and handle cross-device approvals",
                  )}
                </span>
              </div>
              <div className="account-benefit-item">
                <span className="account-benefit-title">{tr("手机端与云协作", "Mobile & Team Collaboration")}</span>
                <span className="account-benefit-desc">
                  {tr(
                    "在手机上查看个人工作台，或加入团队使用共享资源",
                    "View your personal workbench on mobile or join a team to use shared resources",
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

          <SettingsGroup title={tr("已连通的云能力", "Connected Cloud Capabilities")}>
            <SettingsRow
              label={tr("多设备云同步", "Multi-Device Cloud Sync")}
              description={
                syncProvider === "keyline_cloud"
                  ? tr(
                    "当前已开启 Keyline 官方云同步，数据实时在多台设备间增量对齐。",
                    "Keyline Cloud Sync is active. Data syncs incrementally across your devices in real time.",
                  )
                  : tr(
                    "账号已就绪，前往云同步页面可一键开启或切换为官方云同步。",
                    "Your account is ready. Open Cloud Sync settings to enable or switch to Keyline Cloud Sync.",
                  )
              }
            >
              <div className="sync-inline-controls">
                <span className={`sync-pill ${syncProvider === "keyline_cloud" ? "is-green" : "is-idle"}`}>
                  {syncProvider === "keyline_cloud"
                    ? tr("官方云已开启", "Keyline Cloud Active")
                    : tr("未设为官方云", "Not Set to Keyline Cloud")}
                </span>
                {onOpenCloudSync && (
                  <Button variant="capsule" size="small" onClick={onOpenCloudSync}>
                    {tr("云同步设置", "Cloud Sync Settings")}
                  </Button>
                )}
              </div>
            </SettingsRow>
            <SettingsRow
              label={tr("我的其他设备", "Remote Workstations & Collaboration")}
              description={tr(
                "通过实时加密通道查看其他在线电脑的可用引擎、远程派活、飞传附件与异机审批。",
                "View available runtimes on your other online computers, dispatch remote tasks, transfer attachments, and handle remote approvals over an encrypted real-time channel.",
              )}
            >
              <span className={`sync-pill ${onlinePeersCount > 0 ? "is-green" : "is-idle"}`}>
                {onlinePeersCount > 0
                  ? tr(
                    "{count} 台电脑在线",
                    onlinePeersCount === 1 ? "{count} online workstation" : "{count} online workstations",
                    { count: onlinePeersCount },
                  )
                  : tr("暂无其他在线设备", "No other online devices")}
              </span>
            </SettingsRow>
            {isTauri() && typeof cloudStatus?.projectionEnabled === "boolean" && (
              <SettingsRow label={tr("云工作台自动上传", "Automatic workbench uploads")}
                description={tr(
                  "把本机伙伴、任务、近期消息和执行记录上传到自己的网页和手机工作台。关闭只停止后续自动上传，已上传内容会保留。双向同步、设备连接和团队共享单独管理。",
                  "Send partners, tasks, recent messages and run history to your own web and mobile workbench. Turning this off stops future uploads and keeps earlier data. Sync, device access and team sharing are separate.",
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
          </SettingsGroup>

          {(cloudStatus?.devices?.length ?? 0) > 0 && (
            <SettingsGroup
              title={tr("已登录设备（{count}）", "Signed-In Devices & Workstations ({count})", {
                count: cloudStatus!.devices.length,
              })}
            >
              {cloudStatus!.devices.map((dev) => {
                const engines = summarizeAvailableDeviceEngines(dev);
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
                        {dev.isCurrentDevice && <span className="sync-pill is-accent">{tr("本机", "This Device")}</span>}
                      </span>
                    }
                    description={[
                      `${formatPlatformLabel(dev.platform)}${dev.arch ? ` (${dev.arch})` : ""}`,
                      engines.length > 0
                        ? tr("引擎：{engines}", "Runtimes: {engines}", { engines: engines.join(" / ") })
                        : tr("未检测到外部 CLI", "No external CLI detected"),
                      tr("最近活跃：{time}", "Last active: {time}", { time: formatRelativeTime(dev.lastSeenAt) }),
                    ].join(" · ")}
                  >
                    {!dev.isCurrentDevice && (
                      <Button
                        variant="text"
                        size="small"
                        disabled={kickingDeviceId === dev.deviceId}
                        onClick={() => void handleKickDevice(dev.deviceId, dev.name)}
                      >
                        {kickingDeviceId === dev.deviceId ? tr("下线中…", "Signing out…") : tr("下线设备", "Sign Out Device")}
                      </Button>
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
