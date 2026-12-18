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
import {
  defaultDynamicIslandSettings,
  type DynamicIslandSettingsRecord,
  type IslandOverlayPriority,
} from "../panels/dynamic-island-model";
import type { DesktopPetSettingsRecord } from "../panels/mofli-partner";
import {
  formatNotificationTestReport,
  type NativeNotificationDeliveryReport,
} from "../shared/desktop-notifications";
import { useI18n } from "../shared/i18n";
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

type TrFn = ReturnType<typeof useI18n>["tr"];

const REMOTE_APPROVAL_PLATFORM_ZH: Record<string, string> = {
  feishu: "飞书",
  wechat: "微信",
  wecom: "企业微信",
  dingtalk: "钉钉",
};

function getRemoteApprovalPlatformLabel(platform: string, tr: TrFn): string {
  switch (platform) {
    case "feishu":
      return tr("飞书", "Feishu");
    case "wechat":
      return tr("微信", "WeChat");
    case "wecom":
      return tr("企业微信", "WeCom");
    case "dingtalk":
      return tr("钉钉", "DingTalk");
    default:
      return platform;
  }
}

const REMOTE_APPROVAL_DELAY_SECONDS_PRESETS = [0, 15, 30, 60] as const;

function getRemoteApprovalDelayPresetLabel(seconds: number, tr: TrFn): string {
  if (seconds === 0) return tr("立即", "Instant");
  return tr("{seconds}秒", "{seconds}s", { seconds });
}

function formatRemoteApprovalCandidateLabel(candidate: RemoteApprovalCandidate, tr: TrFn): string {
  const platformLabel = getRemoteApprovalPlatformLabel(candidate.platform, tr);
  const zhPlatformLabel = REMOTE_APPROVAL_PLATFORM_ZH[candidate.platform];
  const cleanLabel = candidate.label.trim();
  const base = !cleanLabel || cleanLabel === platformLabel || (zhPlatformLabel && cleanLabel === zhPlatformLabel)
    ? platformLabel
    : (cleanLabel.includes(platformLabel) ? cleanLabel : `${platformLabel} · ${cleanLabel}`);
  return base;
}

function formatNotificationPermissionStatus(
  status: SystemPermissionStatus | null,
  tr: TrFn,
): { active: boolean; text: string } | null {
  switch (status) {
    case "granted":
      return { active: true, text: tr("已授权", "Granted") };
    case "not_determined":
      return { active: false, text: tr("待授权", "Pending") };
    case "denied":
      return { active: false, text: tr("未开启", "Disabled") };
    case "restricted":
      return { active: false, text: tr("受系统限制", "Restricted") };
    case "unsupported":
      return { active: false, text: tr("需在应用包内使用", "App Bundle Required") };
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
  const { tr } = useI18n();
  const caps = usePlatformCapabilities();
  const [enabled, setEnabled] = useState(true);
  const [overlayPriority, setOverlayPriority] = useState<IslandOverlayPriority>("island_first");
  const [petVisible, setPetVisible] = useState(false);
  const [petSettings, setPetSettings] = useState<DesktopPetSettingsRecord>({
    name: "Keyline",
    showOnStartup: true,
    bubbleNotifications: true,
    size: DESKTOP_PET_DEFAULT_SIZE,
    mofli: undefined,
  });
  const [islandVisible, setIslandVisible] = useState(false);
  const [islandSettings, setIslandSettings] = useState<DynamicIslandSettingsRecord>(() => defaultDynamicIslandSettings());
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
    void invoke<{ enabled: boolean; overlayPriority?: IslandOverlayPriority }>("desktop_notification_settings")
      .then((prefs) => {
        if (!mountedRef.current || !prefs) return;
        if (typeof prefs.enabled === "boolean") setEnabled(prefs.enabled);
        if (prefs.overlayPriority === "pet_first" || prefs.overlayPriority === "both" || prefs.overlayPriority === "island_first") {
          setOverlayPriority(prefs.overlayPriority);
        }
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
    void invoke<boolean>("dynamic_island_is_visible")
      .then((v) => {
        if (mountedRef.current) setIslandVisible(Boolean(v));
      })
      .catch(() => {});
    void invoke<DynamicIslandSettingsRecord>("dynamic_island_settings")
      .then((loaded) => {
        if (mountedRef.current && loaded) setIslandSettings(loaded);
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
      listen<{ visible: boolean }>("dynamic-island-state", (event) => {
        if (mountedRef.current) setIslandVisible(Boolean(event.payload?.visible));
      }),
      listen<DynamicIslandSettingsRecord>("dynamic-island-config", (event) => {
        if (mountedRef.current && event.payload) setIslandSettings(event.payload);
      }),
      listen<{ enabled: boolean; overlayPriority?: IslandOverlayPriority }>("desktop-notification-config", (event) => {
        if (!mountedRef.current || !event.payload) return;
        if (typeof event.payload.enabled === "boolean") setEnabled(event.payload.enabled);
        if (event.payload.overlayPriority === "pet_first" || event.payload.overlayPriority === "both" || event.payload.overlayPriority === "island_first") {
          setOverlayPriority(event.payload.overlayPriority);
        }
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
  const islandAlertsEnabled = islandSettings.alertsEnabled !== false;
  const overlayPriorityLabel = overlayPriority === "pet_first"
    ? tr("桌宠气泡优先", "Desktop Pet First")
    : overlayPriority === "both"
      ? tr("灵动岛与桌宠同步", "Sync Both Overlays")
      : tr("灵动岛优先", "Dynamic Island First");

  const permDenied = permStatus === "denied";
  const permStatusMeta = formatNotificationPermissionStatus(permStatus, tr);

  async function saveRemoteApprovalSettings(
    patch: {
      mode?: "auto" | "disabled" | "connector";
      bindingId?: string;
      endpointId?: string;
      delaySeconds?: number;
      syncMatterHandoffs?: boolean;
      handoffDelaySeconds?: number;
    },
    savedMessage = tr("已保存", "Saved"),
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
      setRemoteError(typeof failure === "string" ? failure : tr("保存手机审批设置失败。", "Failed to save mobile approval settings."));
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
        clamped === 0 ? tr("已设为立即同步", "Set to instant sync") : tr("已设为 {seconds} 秒", "Set to {seconds}s", { seconds: clamped }),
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
    ? tr("读取中…", "Loading…")
    : remoteSettings.mode === "disabled"
      ? tr("关闭（仅桌面通知）", "Off (Desktop only)")
      : effectiveCandidate
        ? (remoteSettings.mode === "auto"
          ? tr("{label}（自动）", "{label} (Auto)", { label: formatRemoteApprovalCandidateLabel(effectiveCandidate, tr) })
          : formatRemoteApprovalCandidateLabel(effectiveCandidate, tr))
        : remoteSettings.mode === "connector"
          ? tr("原指定渠道不可用", "Selected channel unavailable")
          : remoteSnap?.requiresExplicitSelection
            ? tr("请选择 1 个渠道", "Select 1 channel")
            : candidates.length === 0
              ? tr("暂未连接外部渠道", "No external channels connected")
              : tr("等待建立老板私聊", "Waiting for direct message with bot");

  const remoteStatus = !remoteSnap
    ? { active: false, text: tr("读取中…", "Loading…") }
    : remoteSettings?.mode === "disabled"
      ? {
          active: false,
          text: tr("仅桌面通知", "Desktop Only"),
          tooltip: tr(
            "所有审批仅通过 Keyline 桌面端提醒，不转发外部 IM。",
            "All approvals notify on Keyline desktop only and are not forwarded to external IMs.",
          ),
        }
      : candidates.length === 0
        ? {
            active: false,
            text: tr("未连接外部渠道", "No External Channels"),
            tooltip: tr(
              "先在「设置 → 外部连接」接入飞书、微信、企业微信或钉钉（无需绑定伙伴），并在私聊发一条消息给机器人即可启用。",
              "Connect Feishu, WeChat, WeCom, or DingTalk in Settings → Connections (no Partner binding required), then send a direct message to the bot to enable.",
            ),
          }
        : remoteSnap.requiresExplicitSelection
          ? {
              active: false,
              text: tr("需指定 1 个渠道", "Channel Selection Required"),
              tooltip: tr(
                "检测到多个可用外部渠道；为避免重复刷屏，请在上方明确指定唯一的手机接收渠道。",
                "Multiple external channels detected. To avoid duplicate alerts, select a single mobile channel above.",
              ),
            }
          : effectiveCandidate
            ? {
                active: true,
                text: delaySeconds === 0
                  ? tr("已就绪 · 立即同步", "Ready · Instant Sync")
                  : tr("已就绪 · {seconds} 秒后转发", "Ready · Forward after {seconds}s", { seconds: delaySeconds }),
                tooltip: effectiveCandidate.platform === "feishu"
                  ? tr(
                      "飞书将以紧凑交互卡片推送，点击按钮直接拍板并原地刷新状态（需在飞书开放平台开启长连接回调「卡片回传交互」）。",
                      "Feishu sends compact interactive cards so you can approve directly and refresh status in place (requires long-connection Card Action callback in Feishu Open Platform).",
                    )
                  : tr(
                      "超时转发后，可在手机端直接回复「批准」「驳回」或选项序号完成远程拍板。",
                      "Once forwarded after timeout, reply Approve, Reject, or an option number on mobile to decide remotely.",
                    ),
              }
            : {
                active: false,
                text: tr("渠道未就绪", "Channel Not Ready"),
                tooltip: tr(
                  "当前指定渠道已停用或尚未建立本人私聊，请启用连接器并私聊一次机器人，或切换其他渠道。",
                  "The selected channel is disabled or has no direct message with you yet. Enable the connector and DM the bot once, or choose another channel.",
                ),
              };

  return (
    <section className="settings-page" aria-labelledby="notifications-settings-heading">
      <SettingsHeading
        id="notifications-settings-heading"
        title={tr("通知与提醒", "Notifications & Alerts")}
        description={tr(
          "管理桌宠气泡提醒与系统横幅通知，并指定审批超时后的唯一手机远程拍板渠道与延时。",
          "Manage Desktop Pet alert bubbles and system banners, and configure a mobile approval forwarding channel and delay.",
        )}
      />

      <SettingsGroup
        title={tr("桌面与系统提醒", "Desktop & System Alerts")}
        actions={notice ? <span className="settings-saved" role="status">{notice}</span> : undefined}
      >
        <SettingsRow
          label={tr("桌面浮层主提醒通道", "Desktop Overlay Alert Routing")}
          htmlFor="settings-overlay-priority"
          tooltip={tr(
            "灵动岛与桌面宠物可同时开启；这里决定提醒优先送达哪一端（或两者同步），未开启任何浮层时自动回退系统原生通知。",
            "Dynamic Island and Desktop Pet can run side-by-side. Choose which overlay receives alerts first (or sync both); falls back to native system notifications if neither overlay is active.",
          )}
        >
          <div className="settings-inline-controls">
            <SettingsSelect
              id="settings-overlay-priority"
              value={overlayPriority}
              selectedLabel={overlayPriorityLabel}
              onChange={(event) => {
                const next = event.target.value as IslandOverlayPriority;
                setOverlayPriority(next);
                setError("");
                void invoke<{ enabled: boolean; overlayPriority?: IslandOverlayPriority }>("desktop_notification_set_overlay_priority", {
                  priority: next,
                })
                  .then((saved) => {
                    if (mountedRef.current && saved?.overlayPriority) {
                      setOverlayPriority(saved.overlayPriority);
                    }
                    showNotice(tr("提醒路由已保存", "Alert routing saved"), 1800);
                  })
                  .catch((failure) => setError(typeof failure === "string" ? failure : tr("保存提醒路由失败。", "Failed to save alert routing.")));
              }}
            >
              <option value="island_first">{tr("灵动岛优先（推荐）", "Dynamic Island First (Recommended)")}</option>
              <option value="pet_first">{tr("桌宠气泡优先", "Desktop Pet First")}</option>
              <option value="both">{tr("灵动岛与桌宠同步", "Sync Both Overlays")}</option>
            </SettingsSelect>
          </div>
        </SettingsRow>
        <SettingsRow
          label={tr("灵动岛弹出提醒", "Dynamic Island Alerts")}
          htmlFor="settings-island-alerts-enabled"
          tooltip={tr(
            "灵动岛显示时在刘海区域轻盈滑出审批、交付与插件提醒；关闭或隐藏灵动岛时自动按路由转给桌宠或系统横幅。",
            "Slide out approval, task, and plugin alerts in the notch while Dynamic Island is visible; routes to Desktop Pet or system banners when hidden or off.",
          )}
        >
          <div className="settings-inline-controls">
            <span
              className="context-settings-status"
              data-active={islandVisible && islandAlertsEnabled ? "true" : undefined}
            >
              {islandAlertsEnabled
                ? (islandVisible
                  ? tr("灵动岛显示中 · 已就绪", "Dynamic Island Visible · Ready")
                  : tr("灵动岛隐藏 · 自动回退", "Dynamic Island Hidden · Fallback"))
                : tr("已关闭", "Off")}
            </span>
            <SettingsSwitch
              id="settings-island-alerts-enabled"
              checked={islandAlertsEnabled}
              aria-label={tr("灵动岛弹出提醒", "Dynamic Island alerts")}
              onChange={(event) => {
                const nextVal = event.target.checked;
                const nextSettings: DynamicIslandSettingsRecord = {
                  ...islandSettings,
                  alertsEnabled: nextVal,
                };
                setIslandSettings(nextSettings);
                setError("");
                void invoke<DynamicIslandSettingsRecord>("dynamic_island_save_settings", {
                  settings: nextSettings,
                })
                  .then((saved) => {
                    if (mountedRef.current && saved) setIslandSettings(saved);
                    showNotice(
                      nextVal ? tr("已开启灵动岛提醒", "Dynamic Island alerts enabled") : tr("已关闭灵动岛提醒", "Dynamic Island alerts disabled"),
                      1800,
                    );
                  })
                  .catch((failure) => setError(typeof failure === "string" ? failure : tr("保存灵动岛提醒设置失败。", "Failed to save Dynamic Island alert settings.")));
              }}
            />
          </div>
        </SettingsRow>
        <SettingsRow
          label={tr("桌宠优先弹出提醒气泡", "Prefer Desktop Pet Alert Bubbles")}
          htmlFor="settings-pet-bubble-notifications"
          tooltip={tr(
            "桌宠显示时优先在桌宠旁展开轻气泡提醒，不重复刷系统横幅；桌宠隐藏或关闭此项时自动回退系统通知。",
            "Show lightweight alert bubbles beside the Desktop Pet when visible instead of duplicating system banners; falls back to system notifications when hidden or disabled.",
          )}
        >
          <div className="settings-inline-controls">
            <span
              className="context-settings-status"
              data-active={petVisible && petBubbleEnabled ? "true" : undefined}
            >
              {petBubbleEnabled
                ? (petVisible
                  ? tr("桌宠显示中 · 优先走气泡", "Desktop Pet Visible · Bubbles First")
                  : tr("桌宠隐藏 · 回退系统横幅", "Desktop Pet Hidden · System Banners"))
                : tr("已关闭", "Off")}
            </span>
            <SettingsSwitch
              id="settings-pet-bubble-notifications"
              checked={petBubbleEnabled}
              aria-label={tr("桌宠优先弹出提醒气泡", "Prefer Desktop Pet alert bubbles")}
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
                    showNotice(
                      nextVal ? tr("已开启桌宠气泡", "Desktop Pet bubbles enabled") : tr("已改为系统通知", "Switched to system notifications"),
                      1800,
                    );
                  })
                  .catch((failure) => setError(typeof failure === "string" ? failure : tr("保存桌宠气泡设置失败。", "Failed to save Desktop Pet bubble settings.")));
              }}
            />
          </div>
        </SettingsRow>
        {caps.nativeNotifications ? (
          <>
            <SettingsRow
              label={tr("开启系统通知提醒", "Enable System Notifications")}
              htmlFor="settings-notifications-enabled"
              tooltip={tr(
                "桌宠隐藏或关闭桌宠气泡时，通过系统横幅弹出提醒并支持点击直达；开启桌宠气泡且桌宠可见时，测试通知也会直接从桌宠弹出。",
                "Show clickable system banners when the Desktop Pet is hidden or bubbles are off. When Desktop Pet bubbles are enabled and visible, test alerts appear on the pet.",
              )}
            >
              <div className="settings-inline-controls">
                <Button
                  variant="capsule"
                  size="small"
                  disabled={(!enabled && !(petVisible && petBubbleEnabled) && !(islandVisible && islandAlertsEnabled)) || testing}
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
                      .catch((failure) => setError(typeof failure === "string" ? failure : tr("发送测试通知失败。", "Failed to send test notification.")))
                      .finally(() => {
                        setTesting(false);
                        refreshPerm();
                      });
                  }}
                >
                  {testing ? tr("发送中…", "Sending…") : tr("测试通知", "Send Test")}
                </Button>
                <SettingsSwitch
                  id="settings-notifications-enabled"
                  checked={enabled}
                  aria-label={tr("开启系统通知提醒", "Enable system notifications")}
                  onChange={(event) => {
                    const next = event.target.checked;
                    setEnabled(next);
                    setError("");
                    void invoke<{ enabled: boolean }>("desktop_notification_set_enabled", { enabled: next })
                      .then((saved) => {
                        if (saved) setEnabled(saved.enabled);
                        showNotice(next ? tr("已开启", "Enabled") : tr("已关闭", "Disabled"), 1800);
                        if (next) refreshPerm();
                      })
                      .catch((failure) => setError(typeof failure === "string" ? failure : tr("保存通知设置失败。", "Failed to save notification settings.")));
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
              label={tr("通知权限状态", "Notification Permission")}
              tooltip={tr(
                "若测试通知已送达但未弹出横幅，请检查屏幕右上角通知中心、系统「专注模式 / 勿扰」，以及「系统设置 → 通知」中的横幅样式和「镜像或共享显示器时允许通知」。",
                "If test notifications are delivered without banners, check Notification Center, Focus / Do Not Disturb, and banner style or Allow Notifications when mirroring/sharing displays in System Settings → Notifications.",
              )}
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
                  {tr("管理权限", "Manage Permissions")}
                </Button>
              </div>
            </SettingsRow>
          </>
        ) : (
          <SettingsRow
            label={tr("原生系统通知", "Native System Notifications")}
            description={tr(
              "当前平台暂不支持原生系统横幅通知，状态会在指挥台、系统托盘和桌面宠物中实时提示。",
              "Native system banners are not supported on this platform. Live status updates still appear in the Workspace, system tray, and Desktop Pet.",
            )}
          >
            <span className="context-settings-status">{tr("不可用", "Unavailable")}</span>
          </SettingsRow>
        )}
      </SettingsGroup>
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}

      <SettingsGroup
        title={tr("手机远程拍板", "Mobile Remote Approval")}
        actions={remoteNotice ? <span className="settings-saved" role="status">{remoteNotice}</span> : undefined}
      >
        <SettingsRow
          label={tr("超时转发渠道", "Timeout Forwarding Channel")}
          htmlFor="settings-remote-approval-channel"
          tooltip={tr(
            "直接绑定软件级外部连接（不依赖任何伙伴）；所有审批默认先在桌面通知，超时未处理时唯一转发至此渠道。",
            "Binds directly to an app-level connection (independent of any Partner). Approvals notify on desktop first and forward only to this channel if unhandled after the delay.",
          )}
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
                  void saveRemoteApprovalSettings({ mode: "disabled" }, tr("已关闭转发", "Forwarding disabled"));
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
                      tr("已保存", "Saved"),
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
                  {tr("原指定连接不可用", "Selected connection unavailable")}
                </option>
              )}
              <option value="disabled">{tr("关闭（仅桌面通知）", "Off (Desktop only)")}</option>
              {candidates.map((candidate) => {
                const ready = candidate.enabled && candidate.hasOwnerDm;
                const stateHint = !candidate.enabled
                  ? tr("（未启用）", " (Disabled)")
                  : !candidate.hasOwnerDm
                    ? tr("（需先私聊一次机器人）", " (DM the bot once first)")
                    : "";
                return (
                  <option
                    key={candidate.endpointId}
                    value={`endpoint:${candidate.endpointId}`}
                    disabled={!ready}
                  >
                    {formatRemoteApprovalCandidateLabel(candidate, tr)}{stateHint}
                  </option>
                );
              })}
            </SettingsSelect>
            {onOpenConnections && (
              <Button variant="capsule" size="small" onClick={onOpenConnections}>
                {tr("管理连接", "Manage Connections")}
              </Button>
            )}
          </div>
        </SettingsRow>

        {remoteSettings && remoteSettings.mode !== "disabled" && (
          <SettingsRow
            label={tr("桌面未处理延时", "Desktop Unhandled Delay")}
            htmlFor="settings-remote-approval-delay"
            tooltip={tr(
              "在电脑前及时处理审批不会打扰手机；设为 0 秒将与桌面同步立即推送（支持 0–{max} 秒）。",
              "Approvals handled promptly at your desk won't disturb your phone. Set to 0s to forward immediately alongside desktop alerts (0–{max}s).",
              { max: MAX_REMOTE_APPROVAL_DELAY_SECONDS },
            )}
          >
            <form
              className="settings-inline-controls"
              onSubmit={(event) => {
                event.preventDefault();
                commitDelayDraft(delayDraft);
              }}
            >
              {REMOTE_APPROVAL_DELAY_SECONDS_PRESETS.map((presetSeconds) => (
                <Button
                  key={presetSeconds}
                  variant={delaySeconds === presetSeconds && delayDraft === undefined ? "filled" : "capsule"}
                  size="small"
                  type="button"
                  disabled={remoteBusy}
                  onClick={() => {
                    setDelayDraft(undefined);
                    if (delaySeconds !== presetSeconds) {
                      void saveRemoteApprovalSettings(
                        { delaySeconds: presetSeconds },
                        presetSeconds === 0
                          ? tr("已设为立即同步", "Set to instant sync")
                          : tr("已设为 {seconds} 秒", "Set to {seconds}s", { seconds: presetSeconds }),
                      );
                    }
                  }}
                >
                  {getRemoteApprovalDelayPresetLabel(presetSeconds, tr)}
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
              <span className="context-settings-status" id="remote-approval-delay-unit">{tr("秒", "sec")}</span>
              {delayDraft !== undefined && (
                <Button variant="capsule" size="small" type="submit" disabled={remoteBusy}>{tr("保存", "Save")}</Button>
              )}
            </form>
          </SettingsRow>
        )}

        {remoteSettings && remoteSettings.mode !== "disabled" && (
          <SettingsRow
            label={tr("离桌同步待处理任务", "Away-from-Desk Task Sync")}
            tooltip={tr(
              "任务本轮交付后若你在电脑端未及时查看，将把简明进展与快捷选项同步到指定手机渠道；在飞书/微信私聊中也支持 /盘面、/简报、/停、/派 等远程指令。",
              "When a task turn finishes and you haven't viewed it on desktop, syncs a brief summary and quick options to your selected mobile channel. Remote commands like /盘面, /简报, /停, and /派 also work in Feishu/WeChat DMs.",
            )}
          >
            <div className="settings-inline-controls">
              <SettingsSwitch
                checked={remoteSettings.syncMatterHandoffs !== false}
                disabled={remoteBusy}
                onChange={(event) => {
                  const checked = event.target.checked;
                  void saveRemoteApprovalSettings(
                    { syncMatterHandoffs: checked },
                    checked ? tr("已开启离桌任务同步", "Away-from-desk sync enabled") : tr("已关闭离桌任务同步", "Away-from-desk sync disabled"),
                  );
                }}
              />
            </div>
          </SettingsRow>
        )}

        <SettingsRow label={tr("转发状态", "Forwarding Status")} tooltip={remoteStatus.tooltip}>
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
