import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_REMOTE_APPROVAL_DELAY_SECONDS,
  MAX_REMOTE_APPROVAL_DELAY_SECONDS,
  type RemoteApprovalCandidate,
  type RemoteApprovalSettingsSnapshot,
} from "../../packages/agent/connectors/types.ts";
import { Button } from "../../packages/ui/index.js";
import { DESKTOP_PET_DEFAULT_SIZE, clampDesktopPetSize } from "../panels/desktop-pet-bubble";
import type { DesktopPetSettingsRecord } from "../panels/mofli-partner";
import {
  formatNotificationTestReport,
  type NativeNotificationDeliveryReport,
} from "../shared/desktop-notifications";
import { PermissionPromptBanner } from "../shared/PermissionPromptBanner";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import {
  fetchSystemPermissions,
  type SystemPermissionStatus,
} from "../shared/system-permissions";
import {
  SettingsGroup,
  SettingsHeading,
  SettingsInput,
  SettingsRow,
  SettingsSelect,
  SettingsSwitch,
} from "./controls";
import "./preferences.css";

const REMOTE_APPROVAL_PLATFORM_LABELS: Record<string, string> = {
  feishu: "飞书",
  wechat: "微信",
  wecom: "企业微信",
  dingtalk: "钉钉",
};

const REMOTE_APPROVAL_DELAY_PRESETS = [
  { label: "立即", seconds: 0 },
  { label: "15秒", seconds: 15 },
  { label: "30秒", seconds: 30 },
  { label: "60秒", seconds: 60 },
] as const;

function formatRemoteApprovalCandidateLabel(candidate: RemoteApprovalCandidate): string {
  const platformLabel = REMOTE_APPROVAL_PLATFORM_LABELS[candidate.platform] ?? candidate.platform;
  const cleanLabel = candidate.label.trim();
  const base = !cleanLabel || cleanLabel === platformLabel
    ? platformLabel
    : (cleanLabel.includes(platformLabel) ? cleanLabel : `${platformLabel} · ${cleanLabel}`);
  return base;
}

function formatNotificationPermissionStatus(
  status: SystemPermissionStatus | null,
): { active: boolean; text: string } | null {
  switch (status) {
    case "granted":
      return { active: true, text: "已授权" };
    case "not_determined":
      return { active: false, text: "待授权" };
    case "denied":
      return { active: false, text: "未开启" };
    case "restricted":
      return { active: false, text: "受系统限制" };
    case "unsupported":
      return { active: false, text: "需在应用包内使用" };
    default:
      return null;
  }
}

export function NotificationsPreferences({
  onOpenPermissions,
  onOpenConnections,
}: {
  onOpenPermissions: () => void;
  onOpenConnections?: () => void;
}) {
  const caps = usePlatformCapabilities();
  const [enabled, setEnabled] = useState(true);
  const [petVisible, setPetVisible] = useState(false);
  const [petSettings, setPetSettings] = useState<DesktopPetSettingsRecord>({
    name: "Keyline",
    showOnStartup: true,
    bubbleNotifications: true,
    size: DESKTOP_PET_DEFAULT_SIZE,
    mofli: undefined,
  });
  const [permStatus, setPermStatus] = useState<SystemPermissionStatus | null>(null);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const [remoteSnap, setRemoteSnap] = useState<RemoteApprovalSettingsSnapshot | null>(null);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteNotice, setRemoteNotice] = useState("");
  const [remoteError, setRemoteError] = useState("");
  const [delayDraft, setDelayDraft] = useState<string | undefined>(undefined);
  const mountedRef = useRef(true);
  const noticeTimerRef = useRef<number | null>(null);
  const remoteNoticeTimerRef = useRef<number | null>(null);

  const showNotice = useCallback((message: string, durationMs = 2200) => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setNotice(message);
    if (message) {
      noticeTimerRef.current = window.setTimeout(() => {
        noticeTimerRef.current = null;
        setNotice((curr) => (curr === message ? "" : curr));
      }, durationMs);
    }
  }, []);

  const showRemoteNotice = useCallback((message: string, durationMs = 2000) => {
    if (remoteNoticeTimerRef.current !== null) {
      window.clearTimeout(remoteNoticeTimerRef.current);
      remoteNoticeTimerRef.current = null;
    }
    setRemoteNotice(message);
    if (message) {
      remoteNoticeTimerRef.current = window.setTimeout(() => {
        remoteNoticeTimerRef.current = null;
        setRemoteNotice((curr) => (curr === message ? "" : curr));
      }, durationMs);
    }
  }, []);

  const refreshPerm = useCallback(() => {
    void fetchSystemPermissions()
      .then((snap) => {
        if (!mountedRef.current || !snap?.supported) return;
        const item = snap.items.find((entry) => entry.kind === "notifications");
        setPermStatus(item?.status ?? null);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const refreshRemoteSettings = () => {
      void invoke<RemoteApprovalSettingsSnapshot>("agent_workspace_rpc", {
        method: "remote_approval_settings_get",
        args: {},
      })
        .then((snap) => {
          if (!mountedRef.current || !snap) return;
          setRemoteSnap(snap);
        })
        .catch(() => {});
    };
    refreshPerm();
    refreshRemoteSettings();
    const handleFocus = () => {
      refreshPerm();
      refreshRemoteSettings();
    };
    window.addEventListener("focus", handleFocus);
    void invoke<{ enabled: boolean }>("desktop_notification_settings")
      .then((prefs) => {
        if (mountedRef.current && prefs && typeof prefs.enabled === "boolean") setEnabled(prefs.enabled);
      })
      .catch(() => {});
    void invoke<boolean>("desktop_pet_is_visible")
      .then((v) => {
        if (mountedRef.current) setPetVisible(Boolean(v));
      })
      .catch(() => {});
    void invoke<DesktopPetSettingsRecord>("desktop_pet_settings")
      .then((loaded) => {
        if (mountedRef.current && loaded) setPetSettings(loaded);
      })
      .catch(() => {});

    const unlisteners: (() => void)[] = [];
    void Promise.all([
      listen<{ visible: boolean }>("desktop-pet-state", (event) => {
        if (mountedRef.current) setPetVisible(Boolean(event.payload?.visible));
      }),
      listen<DesktopPetSettingsRecord>("desktop-pet-config", (event) => {
        if (mountedRef.current && event.payload) setPetSettings(event.payload);
      }),
    ]).then((list) => {
      if (mountedRef.current) unlisteners.push(...list);
      else list.forEach((fn) => fn());
    });

    return () => {
      mountedRef.current = false;
      window.removeEventListener("focus", handleFocus);
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
      if (remoteNoticeTimerRef.current !== null) window.clearTimeout(remoteNoticeTimerRef.current);
      unlisteners.forEach((fn) => fn());
    };
  }, [refreshPerm]);

  const petBubbleEnabled = petSettings.bubbleNotifications !== false;

  const permDenied = permStatus === "denied";
  const permStatusMeta = formatNotificationPermissionStatus(permStatus);

  async function saveRemoteApprovalSettings(
    patch: {
      mode?: "auto" | "disabled" | "connector";
      bindingId?: string;
      endpointId?: string;
      delaySeconds?: number;
      syncMatterHandoffs?: boolean;
      handoffDelaySeconds?: number;
    },
    savedMessage = "已保存",
  ) {
    setRemoteBusy(true);
    setRemoteError("");
    try {
      const updated = await invoke<RemoteApprovalSettingsSnapshot>("agent_workspace_rpc", {
        method: "remote_approval_settings_update",
        args: patch,
      });
      if (updated) {
        setRemoteSnap(updated);
        setDelayDraft(undefined);
      }
      showRemoteNotice(savedMessage, 2000);
    } catch (failure) {
      setRemoteError(typeof failure === "string" ? failure : "保存手机审批设置失败。");
    } finally {
      setRemoteBusy(false);
    }
  }

  function commitDelayDraft(rawText?: string) {
    if (rawText === undefined) return;
    const currentDelay = remoteSnap?.settings.delaySeconds ?? DEFAULT_REMOTE_APPROVAL_DELAY_SECONDS;
    const parsed = Number.parseInt(rawText.trim(), 10);
    if (!Number.isFinite(parsed)) {
      setDelayDraft(undefined);
      return;
    }
    const clamped = Math.max(0, Math.min(MAX_REMOTE_APPROVAL_DELAY_SECONDS, parsed));
    setDelayDraft(undefined);
    if (clamped !== currentDelay) {
      void saveRemoteApprovalSettings(
        { delaySeconds: clamped },
        clamped === 0 ? "已设为立即同步" : `已设为 ${clamped} 秒`,
      );
    }
  }

  const remoteSettings = remoteSnap?.settings;
  const candidates = remoteSnap?.candidates ?? [];
  const effectiveCandidate = remoteSnap?.effectiveCandidate ?? null;
  const delaySeconds = remoteSettings?.delaySeconds ?? DEFAULT_REMOTE_APPROVAL_DELAY_SECONDS;

  const currentSelectValue = !remoteSettings
    ? "__loading__"
    : remoteSettings.mode === "disabled"
      ? "disabled"
      : remoteSettings.mode === "connector" && remoteSettings.endpointId
        ? `endpoint:${remoteSettings.endpointId}`
        : effectiveCandidate
          ? `endpoint:${effectiveCandidate.endpointId}`
          : "unselected";

  const currentSelectedLabel = !remoteSettings
    ? "读取中…"
    : remoteSettings.mode === "disabled"
      ? "关闭（仅桌面通知）"
      : effectiveCandidate
        ? `${formatRemoteApprovalCandidateLabel(effectiveCandidate)}${remoteSettings.mode === "auto" ? "（自动）" : ""}`
        : remoteSettings.mode === "connector"
          ? "原指定渠道不可用"
          : remoteSnap?.requiresExplicitSelection
            ? "请选择 1 个渠道"
            : candidates.length === 0
              ? "暂未连接外部渠道"
              : "等待建立老板私聊";

  const remoteStatus = !remoteSnap
    ? { active: false, text: "读取中…" }
    : remoteSettings?.mode === "disabled"
      ? { active: false, text: "仅桌面通知", tooltip: "所有审批仅通过 Keyline 桌面端提醒，不转发外部 IM。" }
      : candidates.length === 0
        ? {
            active: false,
            text: "未连接外部渠道",
            tooltip: "先在「设置 → 外部连接」接入飞书、微信、企业微信或钉钉（无需绑定伙伴），并在私聊发一条消息给机器人即可启用。",
          }
        : remoteSnap.requiresExplicitSelection
          ? {
              active: false,
              text: "需指定 1 个渠道",
              tooltip: "检测到多个可用外部渠道；为避免重复刷屏，请在上方明确指定唯一的手机接收渠道。",
            }
          : effectiveCandidate
            ? {
                active: true,
                text: delaySeconds === 0 ? "已就绪 · 立即同步" : `已就绪 · ${delaySeconds} 秒后转发`,
                tooltip: effectiveCandidate.platform === "feishu"
                  ? "飞书将以紧凑交互卡片推送，点击按钮直接拍板并原地刷新状态（需在飞书开放平台开启长连接回调「卡片回传交互」）。"
                  : "超时转发后，可在手机端直接回复「批准」「驳回」或选项序号完成远程拍板。",
              }
            : {
                active: false,
                text: "渠道未就绪",
                tooltip: "当前指定渠道已停用或尚未建立本人私聊，请启用连接器并私聊一次机器人，或切换其他渠道。",
              };

  return (
    <section className="settings-page" aria-labelledby="notifications-settings-heading">
      <SettingsHeading
        id="notifications-settings-heading"
        title="通知与提醒"
        description="管理桌宠气泡提醒与系统横幅通知，并指定审批超时后的唯一手机远程拍板渠道与延时。"
      />

      <SettingsGroup
        title="桌面与系统提醒"
        actions={notice ? <span className="settings-saved" role="status">{notice}</span> : undefined}
      >
        <SettingsRow
          label="桌宠优先弹出提醒气泡"
          htmlFor="settings-pet-bubble-notifications"
          tooltip="桌宠显示时优先在桌宠旁展开轻气泡提醒，不重复刷系统横幅；桌宠隐藏或关闭此项时自动回退系统通知。"
        >
          <div className="settings-inline-controls">
            <span
              className="context-settings-status"
              data-active={petVisible && petBubbleEnabled ? "true" : undefined}
            >
              {petBubbleEnabled
                ? (petVisible ? "桌宠显示中 · 优先走气泡" : "桌宠隐藏 · 回退系统横幅")
                : "已关闭"}
            </span>
            <SettingsSwitch
              id="settings-pet-bubble-notifications"
              checked={petBubbleEnabled}
              aria-label="桌宠优先弹出提醒气泡"
              onChange={(event) => {
                const nextVal = event.target.checked;
                const nextSettings: DesktopPetSettingsRecord = {
                  ...petSettings,
                  bubbleNotifications: nextVal,
                };
                setPetSettings(nextSettings);
                setError("");
                void invoke<DesktopPetSettingsRecord>("desktop_pet_save_settings", {
                  settings: {
                    name: nextSettings.name?.trim() || "Keyline",
                    showOnStartup: Boolean(nextSettings.showOnStartup),
                    bubbleNotifications: nextVal,
                    size: clampDesktopPetSize(nextSettings.size),
                    ...(nextSettings.mofli ? { mofli: nextSettings.mofli } : {}),
                  },
                })
                  .then((saved) => {
                    if (mountedRef.current && saved) setPetSettings(saved);
                    showNotice(nextVal ? "已开启桌宠气泡" : "已改为系统通知", 1800);
                  })
                  .catch((failure) => setError(typeof failure === "string" ? failure : "保存桌宠气泡设置失败。"));
              }}
            />
          </div>
        </SettingsRow>
        {caps.nativeNotifications ? (
          <>
            <SettingsRow
              label="开启系统通知提醒"
              htmlFor="settings-notifications-enabled"
              tooltip="桌宠隐藏或关闭桌宠气泡时，通过系统横幅弹出提醒并支持点击直达；开启桌宠气泡且桌宠可见时，测试通知也会直接从桌宠弹出。"
            >
              <div className="settings-inline-controls">
                <Button
                  variant="capsule"
                  size="small"
                  disabled={(!enabled && !(petVisible && petBubbleEnabled)) || testing}
                  onClick={() => {
                    setTesting(true);
                    setError("");
                    void invoke<NativeNotificationDeliveryReport>("desktop_notification_test")
                      .then((report) => {
                        const feedback = formatNotificationTestReport(report);
                        if (feedback.permissionDenied) {
                          setPermStatus("denied");
                        }
                        if (feedback.notice) {
                          showNotice(feedback.notice, 2200);
                        } else {
                          showNotice("");
                        }
                        if (feedback.error) {
                          setError(feedback.error);
                        }
                      })
                      .catch((failure) => setError(typeof failure === "string" ? failure : "发送测试通知失败。"))
                      .finally(() => {
                        setTesting(false);
                        refreshPerm();
                      });
                  }}
                >
                  {testing ? "发送中…" : "测试通知"}
                </Button>
                <SettingsSwitch
                  id="settings-notifications-enabled"
                  checked={enabled}
                  aria-label="开启系统通知提醒"
                  onChange={(event) => {
                    const next = event.target.checked;
                    setEnabled(next);
                    setError("");
                    void invoke<{ enabled: boolean }>("desktop_notification_set_enabled", { enabled: next })
                      .then((saved) => {
                        if (saved) setEnabled(saved.enabled);
                        showNotice(next ? "已开启" : "已关闭", 1800);
                        if (next) refreshPerm();
                      })
                      .catch((failure) => setError(typeof failure === "string" ? failure : "保存通知设置失败。"));
                  }}
                />
              </div>
            </SettingsRow>
            {enabled && permDenied && (
              <div style={{ padding: "8px 14px 10px" }}>
                <PermissionPromptBanner kind="notifications" onGranted={() => setPermStatus("granted")} />
              </div>
            )}
            <SettingsRow
              label="通知权限状态"
              tooltip="若测试通知已送达但未弹出横幅，请检查屏幕右上角通知中心、系统「专注模式 / 勿扰」，以及「系统设置 → 通知」中的横幅样式和「镜像或共享显示器时允许通知」。"
            >
              <div className="settings-inline-controls">
                {permStatusMeta && (
                  <span
                    className="context-settings-status"
                    data-active={permStatusMeta.active ? "true" : undefined}
                  >
                    {permStatusMeta.text}
                  </span>
                )}
                <Button variant="capsule" size="small" onClick={onOpenPermissions}>
                  管理权限
                </Button>
              </div>
            </SettingsRow>
          </>
        ) : (
          <SettingsRow
            label="原生系统通知"
            description="当前平台暂不支持原生系统横幅通知，状态会在指挥台、系统托盘和桌面宠物中实时提示。"
          >
            <span className="context-settings-status">不可用</span>
          </SettingsRow>
        )}
      </SettingsGroup>
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}

      <SettingsGroup
        title="手机远程拍板"
        actions={remoteNotice ? <span className="settings-saved" role="status">{remoteNotice}</span> : undefined}
      >
        <SettingsRow
          label="超时转发渠道"
          htmlFor="settings-remote-approval-channel"
          tooltip="直接绑定软件级外部连接（不依赖任何伙伴）；所有审批默认先在桌面通知，超时未处理时唯一转发至此渠道。"
        >
          <div className="settings-inline-controls">
            <SettingsSelect
              id="settings-remote-approval-channel"
              disabled={remoteBusy || !remoteSnap}
              value={currentSelectValue}
              selectedLabel={currentSelectedLabel}
              onChange={(event) => {
                const val = event.target.value;
                if (val === "disabled") {
                  void saveRemoteApprovalSettings({ mode: "disabled" }, "已关闭转发");
                  return;
                }
                if (val.startsWith("endpoint:")) {
                  const endpointId = val.slice("endpoint:".length);
                  const picked = candidates.find((c) => c.endpointId === endpointId);
                  if (picked) {
                    void saveRemoteApprovalSettings(
                      {
                        mode: "connector",
                        endpointId: picked.endpointId,
                        ...(picked.bindingId ? { bindingId: picked.bindingId } : {}),
                      },
                      "已保存",
                    );
                  }
                }
              }}
            >
              {currentSelectValue === "unselected" && (
                <option value="unselected" disabled>
                  {currentSelectedLabel}
                </option>
              )}
              {remoteSettings?.mode === "connector" && !effectiveCandidate && remoteSettings.endpointId && (
                <option value={`endpoint:${remoteSettings.endpointId}`} disabled>
                  原指定连接不可用
                </option>
              )}
              <option value="disabled">关闭（仅桌面通知）</option>
              {candidates.map((candidate) => {
                const ready = candidate.enabled && candidate.hasOwnerDm;
                const stateHint = !candidate.enabled
                  ? "（未启用）"
                  : !candidate.hasOwnerDm
                    ? "（需先私聊一次机器人）"
                    : "";
                return (
                  <option
                    key={candidate.endpointId}
                    value={`endpoint:${candidate.endpointId}`}
                    disabled={!ready}
                  >
                    {formatRemoteApprovalCandidateLabel(candidate)}{stateHint}
                  </option>
                );
              })}
            </SettingsSelect>
            {onOpenConnections && (
              <Button variant="capsule" size="small" onClick={onOpenConnections}>
                管理连接
              </Button>
            )}
          </div>
        </SettingsRow>

        {remoteSettings && remoteSettings.mode !== "disabled" && (
          <SettingsRow
            label="桌面未处理延时"
            htmlFor="settings-remote-approval-delay"
            tooltip={`在电脑前及时处理审批不会打扰手机；设为 0 秒将与桌面同步立即推送（支持 0–${MAX_REMOTE_APPROVAL_DELAY_SECONDS} 秒）。`}
          >
            <form
              className="settings-inline-controls"
              onSubmit={(event) => {
                event.preventDefault();
                commitDelayDraft(delayDraft);
              }}
            >
              {REMOTE_APPROVAL_DELAY_PRESETS.map((preset) => (
                <Button
                  key={preset.seconds}
                  variant={delaySeconds === preset.seconds && delayDraft === undefined ? "filled" : "capsule"}
                  size="small"
                  type="button"
                  disabled={remoteBusy}
                  onClick={() => {
                    setDelayDraft(undefined);
                    if (delaySeconds !== preset.seconds) {
                      void saveRemoteApprovalSettings(
                        { delaySeconds: preset.seconds },
                        preset.seconds === 0 ? "已设为立即同步" : `已设为 ${preset.seconds} 秒`,
                      );
                    }
                  }}
                >
                  {preset.label}
                </Button>
              ))}
              <SettingsInput
                id="settings-remote-approval-delay"
                type="number"
                min={0}
                max={MAX_REMOTE_APPROVAL_DELAY_SECONDS}
                step={1}
                required
                aria-describedby="remote-approval-delay-unit"
                className="context-hold-input"
                disabled={remoteBusy}
                value={delayDraft ?? delaySeconds}
                onChange={(event) => {
                  const value = event.target.value;
                  setDelayDraft(value === String(delaySeconds) ? undefined : value);
                }}
                onBlur={() => commitDelayDraft(delayDraft)}
              />
              <span className="context-settings-status" id="remote-approval-delay-unit">秒</span>
              {delayDraft !== undefined && (
                <Button variant="capsule" size="small" type="submit" disabled={remoteBusy}>保存</Button>
              )}
            </form>
          </SettingsRow>
        )}

        {remoteSettings && remoteSettings.mode !== "disabled" && (
          <SettingsRow
            label="离桌同步待处理任务"
            tooltip="任务本轮交付后若你在电脑端未及时查看，将把简明进展与快捷选项同步到指定手机渠道；在飞书/微信私聊中也支持 /盘面、/简报、/停、/派 等远程指令。"
          >
            <div className="settings-inline-controls">
              <SettingsSwitch
                checked={remoteSettings.syncMatterHandoffs !== false}
                disabled={remoteBusy}
                onChange={(event) => {
                  const checked = event.target.checked;
                  void saveRemoteApprovalSettings(
                    { syncMatterHandoffs: checked },
                    checked ? "已开启离桌任务同步" : "已关闭离桌任务同步",
                  );
                }}
              />
            </div>
          </SettingsRow>
        )}

        <SettingsRow label="转发状态" tooltip={remoteStatus.tooltip}>
          <span
            className="context-settings-status"
            data-active={remoteStatus.active ? "true" : undefined}
          >
            {remoteStatus.text}
          </span>
        </SettingsRow>
      </SettingsGroup>
      {remoteError && <p className="settings-error keyline-error-text" role="alert">{remoteError}</p>}
    </section>
  );
}
