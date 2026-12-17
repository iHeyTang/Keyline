import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Button, Switch } from "../../packages/ui/index.js";
import type { AgentMofliConfig } from "../../packages/agent/protocol.ts";
import {
  DESKTOP_PET_DEFAULT_SIZE,
  DESKTOP_PET_MAX_SIZE,
  DESKTOP_PET_MIN_SIZE,
  DESKTOP_PET_SIZE_PRESETS,
  DESKTOP_PET_SIZE_STEP,
  clampDesktopPetSize,
} from "../panels/desktop-pet-bubble";
import { MofliAvatarEditor } from "../panels/MofliAvatarEditor";
import { SettingsInfoTip } from "./controls";
import {
  formatNotificationTestReport,
  type NativeNotificationDeliveryReport,
} from "../shared/desktop-notifications";
import { PermissionPromptBanner } from "../shared/PermissionPromptBanner";
import { fetchSystemPermissions } from "../shared/system-permissions";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import { useI18n } from "../shared/i18n";
import {
  defaultDesktopPetMofli,
  resolveDesktopPetMofli,
  type DesktopPetSettingsRecord,
} from "../panels/mofli-partner";

export {
  defaultDesktopPetMofli,
  resolveDesktopPetMofli,
  type DesktopPetSettingsRecord,
};

export function DesktopPetSettings({ onOpenNotifications }: { onOpenNotifications?: () => void } = {}) {
  const { tr } = useI18n();
  const caps = usePlatformCapabilities();
  const [settings, setSettings] = useState<DesktopPetSettingsRecord>({
    name: "Keyline",
    showOnStartup: true,
    bubbleNotifications: true,
    size: DESKTOP_PET_DEFAULT_SIZE,
    mofli: undefined,
  });
  const [nameInput, setNameInput] = useState("Keyline");
  const [visible, setVisible] = useState(false);
  const [busyToggle, setBusyToggle] = useState(false);
  const [notificationsEnabled, setNotificationsEnabled] = useState(true);
  const [notificationPermDenied, setNotificationPermDenied] = useState(false);
  const [testingNotify, setTestingNotify] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string>("");
  const [error, setError] = useState<string>("");
  const mountedRef = useRef(true);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const saveSeqRef = useRef(0);
  const sizeDraggingRef = useRef(false);
  const sizeThrottleTimerRef = useRef<number | null>(null);
  const pendingSizeRef = useRef<number | null>(null);
  const statusNoticeTimerRef = useRef<number | null>(null);

  const showStatusNotice = useCallback((message: string, durationMs = 1800) => {
    if (statusNoticeTimerRef.current !== null) {
      window.clearTimeout(statusNoticeTimerRef.current);
      statusNoticeTimerRef.current = null;
    }
    setStatusNotice(message);
    if (message) {
      statusNoticeTimerRef.current = window.setTimeout(() => {
        statusNoticeTimerRef.current = null;
        setStatusNotice((curr) => (curr === message ? "" : curr));
      }, durationMs);
    }
  }, []);

  const refreshNotifyPerm = useCallback(() => {
    void fetchSystemPermissions()
      .then((snap) => {
        if (!mountedRef.current || !snap?.supported) return;
        const item = snap.items.find((entry) => entry.kind === "notifications");
        setNotificationPermDenied(item?.status === "denied");
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    refreshNotifyPerm();
    window.addEventListener("focus", refreshNotifyPerm);
    void invoke<DesktopPetSettingsRecord>("desktop_pet_settings")
      .then((loaded) => {
        if (!mountedRef.current || !loaded) return;
        setSettings(loaded);
        setNameInput(loaded.name || "Keyline");
      })
      .catch(() => {});
    void invoke<boolean>("desktop_pet_is_visible")
      .then((v) => {
        if (mountedRef.current) setVisible(Boolean(v));
      })
      .catch(() => {});
    void invoke<{ enabled: boolean }>("desktop_notification_settings")
      .then((prefs) => {
        if (mountedRef.current && prefs && typeof prefs.enabled === "boolean") {
          setNotificationsEnabled(prefs.enabled);
        }
      })
      .catch(() => {});

    const unlisteners: (() => void)[] = [];
    void Promise.all([
      listen<{ visible: boolean }>("desktop-pet-state", (event) => {
        if (mountedRef.current) setVisible(Boolean(event.payload?.visible));
      }),
      listen<DesktopPetSettingsRecord>("desktop-pet-config", (event) => {
        if (!mountedRef.current || !event.payload) return;
        const incoming = event.payload;
        setSettings((prev) => (
          sizeDraggingRef.current
            ? { ...incoming, size: prev.size }
            : incoming
        ));
        setNameInput(incoming.name || "Keyline");
      }),
    ]).then((list) => {
      if (mountedRef.current) unlisteners.push(...list);
      else list.forEach((fn) => fn());
    });

    return () => {
      mountedRef.current = false;
      window.removeEventListener("focus", refreshNotifyPerm);
      if (statusNoticeTimerRef.current !== null) window.clearTimeout(statusNoticeTimerRef.current);
      if (sizeThrottleTimerRef.current !== null) window.clearTimeout(sizeThrottleTimerRef.current);
      unlisteners.forEach((fn) => fn());
    };
  }, [refreshNotifyPerm]);

  const persist = useCallback(async (next: DesktopPetSettingsRecord, notice?: string) => {
    const resolvedNotice = notice ?? tr("已同步到桌面宠物", "Synced to Desktop Pet");
    const seq = ++saveSeqRef.current;
    const normalized: DesktopPetSettingsRecord = {
      ...next,
      size: clampDesktopPetSize(next.size),
    };
    setError("");
    setSettings(normalized);
    settingsRef.current = normalized;
    try {
      const saved = await invoke<DesktopPetSettingsRecord>("desktop_pet_save_settings", {
        settings: {
          name: normalized.name.trim() || "Keyline",
          showOnStartup: normalized.showOnStartup,
          bubbleNotifications: normalized.bubbleNotifications !== false,
          size: normalized.size,
          ...(normalized.mofli ? { mofli: normalized.mofli } : {}),
        },
      });
      if (!mountedRef.current || saveSeqRef.current !== seq) return;
      setSettings(saved);
      settingsRef.current = saved;
      setNameInput(saved.name || "Keyline");
      showStatusNotice(resolvedNotice, 1800);
    } catch (failure) {
      if (!mountedRef.current || saveSeqRef.current !== seq) return;
      setError(typeof failure === "string" ? failure : tr("保存桌宠设置失败。", "Failed to save Desktop Pet settings."));
    }
  }, [showStatusNotice, tr]);

  const flushPendingSize = useCallback(() => {
    if (sizeThrottleTimerRef.current !== null) {
      window.clearTimeout(sizeThrottleTimerRef.current);
      sizeThrottleTimerRef.current = null;
    }
    const targetSize = pendingSizeRef.current;
    if (targetSize === null) return;
    pendingSizeRef.current = null;
    void persist(
      { ...settingsRef.current, size: targetSize },
      tr("桌宠大小已设为 {size} px", "Desktop Pet size set to {size} px", { size: targetSize }),
    );
  }, [persist, tr]);

  const handleSlideSize = useCallback((rawSize: number) => {
    const nextSize = clampDesktopPetSize(rawSize);
    pendingSizeRef.current = nextSize;
    setSettings((prev) => {
      const updated = { ...prev, size: nextSize };
      settingsRef.current = updated;
      return updated;
    });
    if (sizeThrottleTimerRef.current === null) {
      sizeThrottleTimerRef.current = window.setTimeout(() => {
        sizeThrottleTimerRef.current = null;
        const target = pendingSizeRef.current;
        if (target === null) return;
        pendingSizeRef.current = null;
        void persist(
          { ...settingsRef.current, size: target },
          tr("桌宠大小已设为 {size} px", "Desktop Pet size set to {size} px", { size: target }),
        );
      }, 45);
    }
  }, [persist, tr]);

  const handleCommitSizeDrag = useCallback(() => {
    sizeDraggingRef.current = false;
    flushPendingSize();
  }, [flushPendingSize]);

  const handleSelectSizePreset = useCallback((presetSize: number) => {
    sizeDraggingRef.current = false;
    pendingSizeRef.current = null;
    if (sizeThrottleTimerRef.current !== null) {
      window.clearTimeout(sizeThrottleTimerRef.current);
      sizeThrottleTimerRef.current = null;
    }
    const nextSize = clampDesktopPetSize(presetSize);
    void persist(
      { ...settingsRef.current, size: nextSize },
      tr("桌宠大小已设为 {size} px", "Desktop Pet size set to {size} px", { size: nextSize }),
    );
  }, [persist, tr]);

  const handleToggleVisible = async (nextVisible: boolean) => {
    if (busyToggle) return;
    setBusyToggle(true);
    setError("");
    try {
      if (nextVisible) {
        await invoke("desktop_pet_show");
      } else {
        await invoke("desktop_pet_hide");
      }
      setVisible(nextVisible);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("切换桌宠状态失败。", "Failed to toggle Desktop Pet visibility."));
    } finally {
      setBusyToggle(false);
    }
  };

  const commitName = () => {
    const trimmed = nameInput.trim() || "Keyline";
    setNameInput(trimmed);
    if (trimmed !== settings.name) {
      void persist({ ...settings, name: trimmed });
    }
  };

  const currentSize = clampDesktopPetSize(settings.size);
  const sizePercent = Math.round(
    ((currentSize - DESKTOP_PET_MIN_SIZE) / (DESKTOP_PET_MAX_SIZE - DESKTOP_PET_MIN_SIZE)) * 100,
  );

  const resolvedMofli = useMemo(
    () => resolveDesktopPetMofli(settings.mofli),
    [settings.mofli],
  );

  const getSizePresetLabel = (preset: { id: string; label: string }) => {
    switch (preset.id) {
      case "sm":
        return tr("小", "S");
      case "md":
        return tr("中", "M");
      case "lg":
        return tr("大", "L");
      case "xl":
        return tr("超大", "XL");
      default:
        return preset.label;
    }
  };

  return (
    <div className="pp-mofli-editor">
      <div className="pp-set-section">
        <div className="pp-set-section-head">
          <h3>{tr("常驻与交互", "Presence & Interaction")}</h3>
          {statusNotice && <span className="pp-set-hint">{statusNotice}</span>}
        </div>
        <div className="pp-set-card">
          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="desktop-pet-visible">{tr("在桌面显示桌宠", "Show Desktop Pet")}</label>
              <SettingsInfoTip content={tr("独立悬浮于所有桌面之上，用于全局任务提醒、审批提示与快速交代任务。", "Floats above all desktops for global task alerts, approval prompts, and quick task dispatch.")} />
            </div>
            <div className="pp-set-control">
              <Switch
                id="desktop-pet-visible"
                checked={visible}
                disabled={busyToggle}
                aria-label={tr("在桌面显示桌宠", "Show Desktop Pet")}
                onChange={(e) => { void handleToggleVisible(e.target.checked); }}
              />
            </div>
          </div>

          <div className="pp-set-row">
            <label className="pp-set-label" htmlFor="desktop-pet-startup">{tr("随 Keyline 启动自动显示", "Show automatically on Keyline launch")}</label>
            <div className="pp-set-control">
              <Switch
                id="desktop-pet-startup"
                checked={settings.showOnStartup}
                aria-label={tr("随 Keyline 启动自动显示", "Show automatically on Keyline launch")}
                onChange={(e) => {
                  void persist({ ...settings, showOnStartup: e.target.checked });
                }}
              />
            </div>
          </div>

          <div className="pp-set-row pp-set-row-stack">
            <div className="pp-set-row-stack-head">
              <div className="pp-set-label-wrap">
                <label className="pp-set-label" htmlFor="desktop-pet-size">{tr("桌宠大小", "Desktop Pet Size")}</label>
                <SettingsInfoTip content={tr("调整悬浮桌宠的显示尺寸（64–156 px），拖动滑块或点选档位可实时生效。", "Adjust the floating Desktop Pet size (64–156 px). Drag the slider or pick a preset to apply live.")} />
              </div>
              <div className="pp-pet-size-head-right">
                <div className="pp-pet-size-presets" role="group" aria-label={tr("桌宠尺寸预设", "Desktop Pet size presets")}>
                  {DESKTOP_PET_SIZE_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className="pp-mofli-chip pp-pet-size-chip"
                      data-active={currentSize === preset.size ? "true" : undefined}
                      onClick={() => handleSelectSizePreset(preset.size)}
                    >
                      {getSizePresetLabel(preset)}
                    </button>
                  ))}
                </div>
                <span className="pp-pet-size-value">{currentSize} px</span>
              </div>
            </div>
            <div className="pp-pet-size-slider-row">
              <span className="pp-pet-size-bound">{DESKTOP_PET_MIN_SIZE}</span>
              <input
                id="desktop-pet-size"
                type="range"
                className="pp-pet-size-slider"
                min={DESKTOP_PET_MIN_SIZE}
                max={DESKTOP_PET_MAX_SIZE}
                step={DESKTOP_PET_SIZE_STEP}
                value={currentSize}
                aria-label={tr("桌宠大小", "Desktop Pet Size")}
                aria-valuetext={tr("{size} 像素", "{size} px", { size: currentSize })}
                style={{ "--pp-pet-size-pct": `${sizePercent}%` } as CSSProperties}
                onPointerDown={() => { sizeDraggingRef.current = true; }}
                onPointerUp={handleCommitSizeDrag}
                onPointerCancel={handleCommitSizeDrag}
                onBlur={handleCommitSizeDrag}
                onChange={(e) => handleSlideSize(Number(e.target.value))}
              />
              <span className="pp-pet-size-bound">{DESKTOP_PET_MAX_SIZE}</span>
            </div>
          </div>

          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="desktop-pet-bubble-notifications">{tr("桌宠优先弹出提醒气泡", "Prefer Desktop Pet notification bubbles")}</label>
              <SettingsInfoTip content={tr("桌宠显示时，任务交付、待拍板审批与紧急消息优先从桌宠上方弹出气泡提示，不重复刷系统横幅；桌宠隐藏或关闭此项时自动回退系统通知。", "When the Desktop Pet is visible, task deliveries, Needs Decision approvals, and urgent alerts appear as bubbles above the pet without duplicating system banners. Automatically falls back to system notifications when hidden or disabled.")} />
            </div>
            <div className="pp-set-control">
              <Switch
                id="desktop-pet-bubble-notifications"
                checked={settings.bubbleNotifications !== false}
                aria-label={tr("桌宠优先弹出提醒气泡", "Prefer Desktop Pet notification bubbles")}
                onChange={(e) => {
                  const nextVal = e.target.checked;
                  void persist(
                    { ...settings, bubbleNotifications: nextVal },
                    nextVal ? tr("已开启桌宠提醒气泡", "Desktop Pet notification bubbles enabled") : tr("已改为仅走系统通知", "Switched to system notifications only"),
                  );
                }}
              />
            </div>
          </div>

          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="desktop-notifications-enabled">{tr("系统通知提醒", "System Notifications")}</label>
              <SettingsInfoTip content={tr("桌宠未显示或关闭桌宠气泡时，通过系统横幅送达提醒，点击可直达对应界面。", "Delivers alerts via system banners when the Desktop Pet is hidden or bubbles are off. Click a banner to jump straight to the relevant view.")} />
            </div>
            <div className="pp-set-control" style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
              {caps.nativeNotifications ? (
                <>
                  <Button
                    variant="glass"
                    size="small"
                    disabled={(!notificationsEnabled && !(visible && settings.bubbleNotifications !== false)) || testingNotify}
                    onClick={() => {
                      setTestingNotify(true);
                      setError("");
                      void invoke<NativeNotificationDeliveryReport>("desktop_notification_test")
                        .then((report) => {
                          const feedback = formatNotificationTestReport(report);
                          if (feedback.permissionDenied) {
                            setNotificationPermDenied(true);
                          }
                          if (feedback.notice) {
                            showStatusNotice(feedback.notice, 2200);
                          } else {
                            showStatusNotice("");
                          }
                          if (feedback.error) {
                            setError(feedback.error);
                          }
                        })
                        .catch((failure) => setError(typeof failure === "string" ? failure : tr("发送测试通知失败。", "Failed to send test notification.")))
                        .finally(() => {
                          setTestingNotify(false);
                          refreshNotifyPerm();
                        });
                    }}
                  >
                    {testingNotify ? tr("发送中…", "Sending…") : tr("测试通知", "Test Notification")}
                  </Button>
                  <Switch
                    id="desktop-notifications-enabled"
                    checked={notificationsEnabled}
                    aria-label={tr("系统通知提醒", "System Notifications")}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setNotificationsEnabled(next);
                      setError("");
                      void invoke<{ enabled: boolean }>("desktop_notification_set_enabled", { enabled: next })
                        .then((saved) => {
                          if (saved) setNotificationsEnabled(saved.enabled);
                          showStatusNotice(next ? tr("已开启系统通知", "System notifications enabled") : tr("已关闭系统通知", "System notifications disabled"), 1800);
                          if (next) refreshNotifyPerm();
                        })
                        .catch((failure) => setError(typeof failure === "string" ? failure : tr("保存通知设置失败。", "Failed to save notification settings.")));
                    }}
                  />
                </>
              ) : (
                <span className="pp-set-hint">{tr("当前平台暂未提供原生横幅通知", "Native banner notifications are not available on this platform")}</span>
              )}
              {onOpenNotifications && (
                <Button variant="text" size="small" onClick={onOpenNotifications}>
                  {tr("详细设置 →", "More Settings →")}
                </Button>
              )}
            </div>
          </div>

          {notificationsEnabled && notificationPermDenied && (
            <div style={{ padding: "8px 12px 2px" }}>
              <PermissionPromptBanner
                kind="notifications"
                onGranted={() => setNotificationPermDenied(false)}
              />
            </div>
          )}

          <div className="pp-set-row">
            <label className="pp-set-label" htmlFor="desktop-pet-name">{tr("桌宠称呼", "Desktop Pet Name")}</label>
            <input
              id="desktop-pet-name"
              type="text"
              className="pp-set-input"
              maxLength={40}
              value={nameInput}
              placeholder="Keyline"
              onChange={(e) => setNameInput(e.target.value)}
              onBlur={commitName}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitName();
                }
              }}
            />
          </div>
        </div>
        {error && <p className="pp-field-error" role="alert">{error}</p>}
      </div>

      <MofliAvatarEditor
        value={resolvedMofli}
        partnerName={settings.name || "Keyline"}
        actionsLabel={tr("全局运行态动作试看（任务推进 / 待拍板 / 完成时自动联动）", "Global status animations preview (automatically reacts to In Progress / Needs Decision / Completed)")}
        hasCustomOverride={Boolean(settings.mofli)}
        onChange={(nextConfig) => {
          void persist({ ...settings, mofli: nextConfig as AgentMofliConfig });
        }}
        onResetDefault={() => {
          void persist({ ...settings, mofli: undefined }, tr("已恢复默认桌宠形象", "Restored default Desktop Pet appearance"));
        }}
      />
    </div>
  );
}
