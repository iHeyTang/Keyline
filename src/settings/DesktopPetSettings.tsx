import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Switch } from "../../packages/ui/index.js";
import type { AgentMofliConfig } from "../../packages/agent/protocol.ts";
import { MofliAvatarEditor } from "../panels/MofliAvatarEditor";
import { SettingsInfoTip } from "./controls";
import {
  formatNotificationTestReport,
  type NativeNotificationDeliveryReport,
} from "../shared/desktop-notifications";
import { PermissionPromptBanner } from "../shared/PermissionPromptBanner";
import { fetchSystemPermissions } from "../shared/system-permissions";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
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
  const caps = usePlatformCapabilities();
  const [settings, setSettings] = useState<DesktopPetSettingsRecord>({
    name: "Keyline",
    showOnStartup: false,
    bubbleNotifications: true,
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
        setSettings(event.payload);
        setNameInput(event.payload.name || "Keyline");
      }),
    ]).then((list) => {
      if (mountedRef.current) unlisteners.push(...list);
      else list.forEach((fn) => fn());
    });

    return () => {
      mountedRef.current = false;
      window.removeEventListener("focus", refreshNotifyPerm);
      if (statusNoticeTimerRef.current !== null) window.clearTimeout(statusNoticeTimerRef.current);
      unlisteners.forEach((fn) => fn());
    };
  }, [refreshNotifyPerm]);

  const persist = useCallback(async (next: DesktopPetSettingsRecord, notice = "已同步到桌面宠物") => {
    setError("");
    setSettings(next);
    try {
      const saved = await invoke<DesktopPetSettingsRecord>("desktop_pet_save_settings", {
        settings: {
          name: next.name.trim() || "Keyline",
          showOnStartup: next.showOnStartup,
          bubbleNotifications: next.bubbleNotifications !== false,
          ...(next.mofli ? { mofli: next.mofli } : {}),
        },
      });
      setSettings(saved);
      setNameInput(saved.name || "Keyline");
      showStatusNotice(notice, 1800);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "保存桌宠设置失败。");
    }
  }, [showStatusNotice]);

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
      setError(typeof failure === "string" ? failure : "切换桌宠状态失败。");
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

  const resolvedMofli = useMemo(
    () => resolveDesktopPetMofli(settings.mofli),
    [settings.mofli],
  );

  return (
    <div className="pp-mofli-editor">
      <div className="pp-set-section">
        <div className="pp-set-section-head">
          <h3>常驻与交互</h3>
          {statusNotice && <span className="pp-set-hint">{statusNotice}</span>}
        </div>
        <div className="pp-set-card">
          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="desktop-pet-visible">在桌面显示桌宠</label>
              <SettingsInfoTip content="独立悬浮于所有桌面之上，用于全局任务提醒、审批提示与快速交代任务。" />
            </div>
            <div className="pp-set-control">
              <Switch
                id="desktop-pet-visible"
                checked={visible}
                disabled={busyToggle}
                aria-label="在桌面显示桌宠"
                onChange={(e) => { void handleToggleVisible(e.target.checked); }}
              />
            </div>
          </div>

          <div className="pp-set-row">
            <label className="pp-set-label" htmlFor="desktop-pet-startup">随 Keyline 启动自动显示</label>
            <div className="pp-set-control">
              <Switch
                id="desktop-pet-startup"
                checked={settings.showOnStartup}
                aria-label="随 Keyline 启动自动显示"
                onChange={(e) => {
                  void persist({ ...settings, showOnStartup: e.target.checked });
                }}
              />
            </div>
          </div>

          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="desktop-pet-bubble-notifications">桌宠优先弹出提醒气泡</label>
              <SettingsInfoTip content="桌宠显示时，任务交付、待拍板审批与紧急消息优先从桌宠上方弹出气泡提示，不重复刷系统横幅；桌宠隐藏或关闭此项时自动回退系统通知。" />
            </div>
            <div className="pp-set-control">
              <Switch
                id="desktop-pet-bubble-notifications"
                checked={settings.bubbleNotifications !== false}
                aria-label="桌宠优先弹出提醒气泡"
                onChange={(e) => {
                  const nextVal = e.target.checked;
                  void persist(
                    { ...settings, bubbleNotifications: nextVal },
                    nextVal ? "已开启桌宠提醒气泡" : "已改为仅走系统通知",
                  );
                }}
              />
            </div>
          </div>

          <div className="pp-set-row">
            <div className="pp-set-label-wrap">
              <label className="pp-set-label" htmlFor="desktop-notifications-enabled">系统通知提醒</label>
              <SettingsInfoTip content="桌宠未显示或关闭桌宠气泡时，通过系统横幅送达提醒，点击可直达对应界面。" />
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
                        .catch((failure) => setError(typeof failure === "string" ? failure : "发送测试通知失败。"))
                        .finally(() => {
                          setTestingNotify(false);
                          refreshNotifyPerm();
                        });
                    }}
                  >
                    {testingNotify ? "发送中…" : "测试通知"}
                  </Button>
                  <Switch
                    id="desktop-notifications-enabled"
                    checked={notificationsEnabled}
                    aria-label="系统通知提醒"
                    onChange={(e) => {
                      const next = e.target.checked;
                      setNotificationsEnabled(next);
                      setError("");
                      void invoke<{ enabled: boolean }>("desktop_notification_set_enabled", { enabled: next })
                        .then((saved) => {
                          if (saved) setNotificationsEnabled(saved.enabled);
                          showStatusNotice(next ? "已开启系统通知" : "已关闭系统通知", 1800);
                          if (next) refreshNotifyPerm();
                        })
                        .catch((failure) => setError(typeof failure === "string" ? failure : "保存通知设置失败。"));
                    }}
                  />
                </>
              ) : (
                <span className="pp-set-hint">当前平台暂未提供原生横幅通知</span>
              )}
              {onOpenNotifications && (
                <Button variant="text" size="small" onClick={onOpenNotifications}>
                  详细设置 →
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
            <label className="pp-set-label" htmlFor="desktop-pet-name">桌宠称呼</label>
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
        actionsLabel="全局运行态动作试看（任务推进 / 待拍板 / 完成时自动联动）"
        hasCustomOverride={Boolean(settings.mofli)}
        onChange={(nextConfig) => {
          void persist({ ...settings, mofli: nextConfig as AgentMofliConfig });
        }}
        onResetDefault={() => {
          void persist({ ...settings, mofli: undefined }, "已恢复默认桌宠形象");
        }}
      />
    </div>
  );
}
