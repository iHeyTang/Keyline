import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button, Modal, TextField } from "../../packages/ui/index.js";
import { useNotice } from "../shared/FloatingNotice";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import { UserMofliAvatar } from "../shared/UserMofliAvatar";
import { UserProfileModal } from "../shared/UserProfileModal";
import {
  pickRemoteApproveOptionId,
  pickRemoteRejectOptionId,
  requiresFullApprovalDetails,
} from "../shared/approval-presentation";
import type { ApprovalRequest } from "../../packages/agent/protocol.ts";
import {
  deviceDisplayName,
  deviceNameForId,
  formatCloudRegionLabel,
  formatCloudWsStatusLabel,
  isRemoteAccessBlocked,
  otherComputers,
  resolveCloudAvatarUrl,
  summarizeAvailableDeviceEngines,
  type CloudDeviceView,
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

function DeviceRemarkEditor({ device, onClose, onSaved }: {
  device: CloudDeviceView;
  onClose: () => void;
  onSaved: (status: CloudStatusSnapshotView) => void;
}) {
  const { tr } = useI18n();
  const formId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(device.remark ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const remark = draft.trim();
  const changed = remark !== (device.remark ?? "");
  useEffect(() => { input.current?.select(); }, []);

  const save = async () => {
    if (saving || !changed) return;
    setSaving(true);
    setError("");
    try {
      const { status } = await workspaceRpc<{ status: CloudStatusSnapshotView }>("cloud_device_remark", {
        deviceId: device.deviceId, remark,
      });
      onSaved(status);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : typeof failure === "string" ? failure
        : tr("保存备注失败，请重试。", "Could not save this label. Try again."));
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      size="compact"
      title={tr("设备备注", "Device label")}
      description={tr("设备原名 · {name}", "Device name · {name}", { name: device.name })}
      onCancel={() => { if (!saving) onClose(); }}
      actions={<>
        <Button variant="text" disabled={saving} onClick={onClose}>{tr("取消", "Cancel")}</Button>
        <Button type="submit" form={formId} variant="filled" disabled={saving || !changed}>
          {saving ? tr("保存中…", "Saving…") : remark || !device.remark ? tr("保存", "Save") : tr("恢复原名", "Restore name")}
        </Button>
      </>}
    >
      <form id={formId} onSubmit={event => { event.preventDefault(); void save(); }}>
        <TextField
          ref={input}
          className="settings-control"
          aria-label={tr("设备备注", "Device label")}
          placeholder={device.name}
          autoComplete="off"
          maxLength={32}
          value={draft}
          onChange={event => { setDraft(event.target.value); setError(""); }}
          disabled={saving}
        />
        <div className="settings-note sync-device-hint">
          <span>{tr("留空恢复原名，仅对本账号生效。", "Leave blank to use the original name. Only visible to you.")}</span>
          <span>{draft.length}/32</span>
        </div>
        {error && <p className="settings-error" role="alert">{error}</p>}
      </form>
    </Modal>
  );
}

export type AccountLoadPhase = "loading" | "ready" | "error";

export async function loadAccountCloudStatus(params: {
  hasSnapshot: () => boolean;
  skipLocalSnapshot?: boolean;
  fetchStatus: (args?: { refreshMeta?: boolean; refreshDevices?: boolean }) => Promise<CloudStatusSnapshotView>;
  onSnapshot: (status: CloudStatusSnapshotView, source: "local" | "refresh") => boolean;
}): Promise<void> {
  if (!params.skipLocalSnapshot && !params.hasSnapshot()) {
    const cached = await params.fetchStatus();
    if (!params.onSnapshot(cached, "local")) return;
  }
  const fresh = await params.fetchStatus({ refreshMeta: true, refreshDevices: true });
  params.onSnapshot(fresh, "refresh");
}

function didCloudAccountChange(
  prev: CloudStatusSnapshotView | null,
  next: CloudStatusSnapshotView,
): boolean {
  if (!prev) return false;
  return (
    prev.signedIn !== next.signedIn
    || prev.user?.id !== next.user?.id
    || prev.serverUrl !== next.serverUrl
  );
}

export function AccountSettings({
  initialCloudStatus,
  onOpenBackup,
  onOpenServices,
}: {
  initialCloudStatus?: CloudStatusSnapshotView | null;
  onOpenBackup?: () => void;
  onOpenServices?: () => void;
}) {
  const { tr } = useI18n();
  const [cloudStatus, setCloudStatus] = useState<CloudStatusSnapshotView | null>(() => initialCloudStatus ?? null);
  const [loadPhase, setLoadPhase] = useState<AccountLoadPhase>(() => (initialCloudStatus ? "ready" : "loading"));
  const [loadErrorMessage, setLoadErrorMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [kickingDeviceId, setKickingDeviceId] = useState<string | null>(null);
  const [remarkTarget, setRemarkTarget] = useState<{ deviceId: string; account: string }>();
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const showNotice = useNotice();
  const setError = useNotice("error");
  const cloudStatusRef = useRef<CloudStatusSnapshotView | null>(initialCloudStatus ?? null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const snapshotVersionRef = useRef(0);
  const userActionVersionRef = useRef(0);

  const applyCloudStatus = useCallback((
    next: CloudStatusSnapshotView,
    options?: { userAction?: boolean },
  ) => {
    const accountChanged = didCloudAccountChange(cloudStatusRef.current, next);
    snapshotVersionRef.current += 1;
    if (options?.userAction || accountChanged) {
      userActionVersionRef.current += 1;
    }
    cloudStatusRef.current = next;
    setCloudStatus(next);
    setLoadPhase("ready");
    setLoadErrorMessage("");
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!initialCloudStatus || cloudStatusRef.current) return;
    applyCloudStatus(initialCloudStatus);
  }, [applyCloudStatus, initialCloudStatus]);

  const load = useCallback(async (options?: { skipLocalSnapshot?: boolean }) => {
    const seq = ++loadSeqRef.current;
    const startSnapshotVersion = snapshotVersionRef.current;
    const startUserActionVersion = userActionVersionRef.current;
    if (!cloudStatusRef.current) {
      setLoadPhase("loading");
      setLoadErrorMessage("");
    }
    try {
      await loadAccountCloudStatus({
        hasSnapshot: () => Boolean(cloudStatusRef.current),
        skipLocalSnapshot: options?.skipLocalSnapshot,
        fetchStatus: (args) => workspaceRpc<CloudStatusSnapshotView>("cloud_status_get", args ?? {}),
        onSnapshot: (status, source) => {
          if (!mountedRef.current || loadSeqRef.current !== seq || userActionVersionRef.current !== startUserActionVersion) {
            return false;
          }
          if (source === "local" && snapshotVersionRef.current !== startSnapshotVersion) {
            return true;
          }
          applyCloudStatus(status);
          return true;
        },
      });
    } catch (failure) {
      if (!mountedRef.current || loadSeqRef.current !== seq || userActionVersionRef.current !== startUserActionVersion) return;
      const message = failure instanceof Error && failure.message
        ? failure.message
        : typeof failure === "string" && failure.trim()
          ? failure
          : trCurrent("读取账号状态失败。", "Failed to load account status.");
      if (!cloudStatusRef.current) {
        setLoadPhase("error");
        setLoadErrorMessage(message);
      } else {
        setError(message);
      }
    }
  }, [applyCloudStatus, setError]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let mounted = true;
    let dispose: UnlistenFn | undefined;
    void listen<CloudStatusSnapshotView>("cloud-state-update", ({ payload }) => {
      if (!mounted || !payload) return;
      applyCloudStatus(payload);
    }).then((unlisten) => {
      if (mounted) dispose = unlisten;
      else unlisten();
    }).catch(() => {});
    return () => {
      mounted = false;
      dispose?.();
    };
  }, [applyCloudStatus]);

  const handleRefreshDevices = async () => {
    setBusy(true);
    setError("");
    showNotice("");
    try {
      const res = await workspaceRpc<{ status: CloudStatusSnapshotView }>("cloud_devices_refresh");
      if (res?.status) applyCloudStatus(res.status, { userAction: true });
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
      if (res?.status) applyCloudStatus(res.status, { userAction: true });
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
        applyCloudStatus(res.status, { userAction: true });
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
      applyCloudStatus(next, { userAction: true });
      showNotice(tr("已退出 Keyline 账号，本机数据均完整保留。", "Signed out of your Keyline account. All local data remains intact."));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("退出登录失败。", "Failed to sign out."));
    } finally {
      setBusy(false);
    }
  };

  const signedIn = Boolean(cloudStatus?.signedIn && cloudStatus.user);
  const profileAvatarUrl = resolveCloudAvatarUrl(cloudStatus?.serverUrl, cloudStatus?.user?.avatarUrl);
  useEffect(() => {
    setAvatarFailed(false);
  }, [profileAvatarUrl]);
  const cloudInactive = cloudStatus?.personalCloudEnabled === false;
  const remoteBlocked = isRemoteAccessBlocked(cloudStatus);
  const account = cloudStatus?.serverUrl + "/" + cloudStatus?.user?.id;
  const editingDevice = cloudStatus?.supportsDeviceRemarks && remarkTarget?.account === account
    ? cloudStatus.devices.find(d => d.deviceId === remarkTarget.deviceId)
    : undefined;
  const computers = cloudStatus ? otherComputers(cloudStatus) : [];
  const onlinePeersCount = computers.filter(d => d.online).length;

  return (
    <div className="settings-page sync-page">
      {!cloudStatus ? (
        loadPhase === "error" ? (
          <SettingsGroup>
            <SettingsRow
              label={tr("暂时无法读取账号状态", "Could not load account status")}
              description={loadErrorMessage || tr("请检查连接后重试。", "Check your connection and try again.")}
            >
              <Button variant="capsule" size="small" onClick={() => void load()}>
                {tr("重试", "Retry")}
              </Button>
            </SettingsRow>
          </SettingsGroup>
        ) : (
          <p className="settings-note" role="status">
            {tr("正在读取 Keyline 账号…", "Loading Keyline Account…")}
          </p>
        )
      ) : !signedIn ? (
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
                    "登录后可免费使用 P2P 直连、在线文本转发与异机审批；新用户可获限时赠送额度体验内置 AI。跨设备附件/文件传输和团队主动分享需开通个人云服务。",
                    "Sign in for free P2P direct, live text relay and remote approvals, plus new-user bonus credit for built-in AI. Cross-device file transfers and team publishing require Personal Cloud.",
                  )}
                </div>
              </div>
            </div>

            {cloudStatus.sessionEndedReason && (
              <div className="account-session-alert" role="alert">
                <span className="account-session-alert-title">{tr("上次登录已失效", "Previous sign-in ended")}</span>
                <span className="account-session-alert-body">{cloudStatus.sessionEndedReason}</span>
              </div>
            )}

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
                <span className="account-benefit-title">{tr("团队分享", "Team sharing")}</span>
                <span className="account-benefit-desc">
                  {tr(
                    "加入团队后可查看成员分享的资源。个人任务和对话保持私密。",
                    "See resources shared by members. Your tasks and chats stay private.",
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
                    applyCloudStatus(next, { userAction: true });
                    showNotice(
                      tr("欢迎使用 Keyline，{name}。", "Welcome to Keyline, {name}.", {
                        name: next.user?.displayName || next.user?.email || trCurrent("Keyline 用户", "Keyline User"),
                      }),
                    );
                    void load({ skipLocalSnapshot: true });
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
                <div className={`account-avatar-badge is-signed-in${profileAvatarUrl && !avatarFailed ? "" : " is-mofli"}`} aria-hidden="true">
                  {profileAvatarUrl && !avatarFailed ? (
                    <img
                      className="account-avatar-img"
                      src={profileAvatarUrl}
                      alt=""
                      onError={() => setAvatarFailed(true)}
                    />
                  ) : (
                    <UserMofliAvatar
                      userId={cloudStatus?.user?.id}
                      displayName={cloudStatus?.user?.displayName}
                      email={cloudStatus?.user?.email}
                      size="md"
                      className="account-avatar-mofli"
                    />
                  )}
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
                    {cloudStatus?.user?.email} · {tr("当前设备「{deviceName}」", "This device \"{deviceName}\"", {
                      deviceName: deviceNameForId(cloudStatus, cloudStatus?.deviceId, cloudStatus?.deviceName ?? ""),
                    })}
                  </div>
                </div>
              </div>
              <div className="sync-hero-actions">
                {cloudStatus?.supportsUserProfile !== false && (
                  <Button variant="capsule" size="small" disabled={busy} onClick={() => setProfileModalOpen(true)}>
                    {tr("编辑资料", "Edit Profile")}
                  </Button>
                )}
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
            {remoteBlocked ? (
              <SettingsRow label={tr("个人云服务未开通", "Personal cloud inactive")}
                description={tr("开通后可跨设备 P2P 直连或在线转发访问电脑与审批，服务端不留存个人业务数据。本机工作和备份不受影响。", "Activate for cross-device P2P or live relay access and approvals with zero server retention. Local work and backups remain available.")}>
                {onOpenServices && (
                  <Button variant="filled" size="small" onClick={onOpenServices}>{tr("查看权益", "View benefits")}</Button>
                )}
              </SettingsRow>
            ) : (
              <>
                <SettingsRow
                  label={tr("远程访问", "Remote Access")}
                  description={cloudInactive
                    ? tr(
                      "P2P 直连、在线文本操作与远程审批免费可用，服务端不留存个人业务数据。跨设备附件上传与远程文件/产物传输需开通个人云服务。",
                      "Free P2P direct, live text relay and remote approvals with zero server retention. Cross-device attachments and file/artifact transfers require Personal Cloud.",
                    )
                    : tr(
                      "优先通过 P2P 直连访问在线电脑，无法直连时由服务端实时转发，服务端不留存个人对话、任务和文件。",
                      "Connects to your online computer via P2P first or live relay. The server retains no personal chats, tasks, or files.",
                    )}
                >
                  <div className="sync-inline-controls">
                    <span className={`sync-pill ${onlinePeersCount > 0 ? "is-green" : "is-idle"}`}>
                      {onlinePeersCount > 0
                        ? tr(
                          "{count} 台电脑在线",
                          onlinePeersCount === 1 ? "{count} online workstation" : "{count} online workstations",
                          { count: onlinePeersCount },
                        )
                        : tr("暂无其他在线电脑", "No other online computers")}
                    </span>
                    {cloudInactive && onOpenServices && (
                      <Button variant="capsule" size="small" onClick={onOpenServices}>{tr("个人云权益", "Cloud benefits")}</Button>
                    )}
                  </div>
                </SettingsRow>
              </>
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
                const name = deviceDisplayName(dev);
                const isCurrent = dev.isCurrentDevice || dev.deviceId === cloudStatus?.deviceId;
                const canVisit = !remoteBlocked && isTauri() && computers.some(computer => computer.deviceId === dev.deviceId);
                return (
                  <SettingsRow
                    key={dev.deviceId}
                    className="sync-device-row"
                    label={
                      <span className="sync-device-label">
                        <span className={`sync-dot-pill ${dev.online ? "is-ok" : "is-idle"}`}>
                          <span className="sync-dot" aria-hidden="true" />
                          {dev.online ? tr("在线", "Online") : tr("离线", "Offline")}
                        </span>
                        <span className="sync-device-name" title={name}>{name}</span>
                        {isCurrent && <span className="sync-pill is-accent">{tr("本机", "This Device")}</span>}
                      </span>
                    }
                    description={[
                      name !== dev.name ? dev.name : null,
                      `${formatPlatformLabel(dev.platform)}${dev.arch ? ` (${dev.arch})` : ""}`,
                      engines.length > 0
                        ? tr("引擎：{engines}", "Runtimes: {engines}", { engines: engines.join(" / ") })
                        : null,
                      tr("最近活跃：{time}", "Last active: {time}", { time: formatRelativeTime(dev.lastSeenAt) }),
                    ].filter(Boolean).join(" · ")}
                  >
                    {(!isCurrent || cloudStatus?.supportsDeviceRemarks) && (
                      <div className="sync-inline-controls">
                        {canVisit && (
                          <Button variant="capsule" size="small"
                            disabled={kickingDeviceId === dev.deviceId}
                            onClick={() => window.dispatchEvent(new CustomEvent("keyline:open-remote-workspace", {
                              detail: { deviceId: dev.deviceId },
                            }))}
                          >
                            {dev.online ? tr("远程访问", "Remote Access") : tr("查看记录与排队", "Records & Queue")}
                          </Button>
                        )}
                        {cloudStatus?.supportsDeviceRemarks && (
                          <Button
                            variant="text"
                            size="small"
                            disabled={kickingDeviceId === dev.deviceId}
                            onClick={() => setRemarkTarget({ deviceId: dev.deviceId, account })}
                          >
                            {dev.remark ? tr("修改备注", "Edit label") : tr("设置备注", "Add label")}
                          </Button>
                        )}
                        {!isCurrent && <Button
                          variant="text"
                          size="small"
                          disabled={kickingDeviceId === dev.deviceId}
                          onClick={() => void handleKickDevice(dev.deviceId, name)}
                        >
                          {kickingDeviceId === dev.deviceId ? tr("下线中…", "Signing out…") : tr("下线设备", "Sign Out Device")}
                        </Button>}
                      </div>
                    )}
                  </SettingsRow>
                );
              })}
            </SettingsGroup>
          )}

          {profileModalOpen && cloudStatus?.user && (
        <UserProfileModal
          open={profileModalOpen}
          user={cloudStatus.user}
          serverUrl={cloudStatus.serverUrl}
          onClose={() => setProfileModalOpen(false)}
          onSaved={(next) => {
            applyCloudStatus(next, { userAction: true });
            showNotice(tr("已更新个人资料。", "Profile updated."));
          }}
        />
      )}
      {editingDevice && (
            <DeviceRemarkEditor
              device={editingDevice}
              onClose={() => setRemarkTarget(undefined)}
              onSaved={status => {
                const current = cloudStatusRef.current;
                if (current?.serverUrl === status.serverUrl && current.user?.id === status.user?.id) {
                  applyCloudStatus(status, { userAction: true });
                }
              }}
            />
          )}

          {!remoteBlocked && (cloudStatus?.remotePendingApprovals?.length ?? 0) > 0 && (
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
                        {tr("来自「{deviceName}」", "From \"{deviceName}\"", {
                          deviceName: deviceNameForId(cloudStatus, ap.requestDeviceId, ap.requestDeviceName),
                        })}
                      </span>
                      <span>{ap.title}</span>
                    </span>
                  }
                  description={ap.summary || tr("远端工位等待你的确认后继续执行。", "Remote workstation is waiting for your confirmation to continue.")}
                >
                  {ap.actionKind === "secret_input" ? (
                    <span className="sync-pill is-idle">{tr("机密项仅限发起本机录入", "Secrets must be entered on the originating device")}</span>
                  ) : requiresFullApprovalDetails({
                    actionKind: ap.actionKind as ApprovalRequest["actionKind"],
                    detail: ap.detail ?? {},
                  }) ? (
                    <div className="sync-inline-controls">
                      <span className="sync-pill is-idle">
                        {tr("请前往完整审批卡核对详情后确认", "Review full details in workspace before approving")}
                      </span>
                      <Button
                        variant="capsule"
                        size="small"
                        disabled={busy}
                        onClick={() => void handleResolveRemoteApproval(ap, "rejected", pickRemoteRejectOptionId(ap.options))}
                      >
                        {tr("拒绝", "Reject")}
                      </Button>
                    </div>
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
