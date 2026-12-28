import { isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { tr as translate, useI18n } from "../shared/i18n";
import { isWebShellDocument } from "../shared/mobile-web";
import { SettingsGroup, SettingsHeading } from "./controls";
import { PermissionGlyph } from "../shared/PermissionPromptBanner";
import {
  fetchSystemPermissions,
  openSystemPermissionSettings,
  requestSystemPermission,
  type SystemPermissionItem,
  type SystemPermissionKind,
  type SystemPermissionsSnapshot,
} from "../shared/system-permissions";
import "./system-permissions.css";

type TrFn = ReturnType<typeof useI18n>["tr"];

function statusLabel(
  item: SystemPermissionItem,
  tr: TrFn,
): { text: string; tone: "granted" | "pending" | "denied" | "muted" } {
  switch (item.status) {
    case "granted":
      return { text: tr("已授权", "Granted"), tone: "granted" };
    case "not_determined":
      return { text: tr("未授权", "Not Requested"), tone: "pending" };
    case "denied":
      return { text: tr("未开启", "Disabled"), tone: "denied" };
    case "restricted":
      return { text: tr("受系统限制", "Restricted"), tone: "denied" };
    default:
      return { text: tr("需在应用包内使用", "App Bundle Required"), tone: "muted" };
  }
}

function localizedPermissionCopy(
  item: SystemPermissionItem,
  tr: TrFn,
): { title: string; description: string; settingsPath: string } {
  switch (item.kind) {
    case "microphone":
      return {
        title: tr(item.title, "Microphone"),
        description: tr(item.description, "Voice input for commands, conversations, and task descriptions"),
        settingsPath: tr(item.settingsPath, "System Settings → Privacy & Security → Microphone"),
      };
    case "speech_recognition":
      return {
        title: tr(item.title, "Speech Recognition"),
        description: tr(item.description, "Transcribe spoken input to text in real time"),
        settingsPath: tr(item.settingsPath, "System Settings → Privacy & Security → Speech Recognition"),
      };
    case "screen_recording":
      return {
        title: tr(item.title, "Screen Recording"),
        description: tr(item.description, "Global area screenshot (⇧⌥A) and screen color picker"),
        settingsPath: tr(item.settingsPath, "System Settings → Privacy & Security → Screen Recording"),
      };
    case "accessibility":
      return {
        title: tr(item.title, "Accessibility"),
        description: tr(item.description, "Read text selections in other apps and replace rewritten text in place"),
        settingsPath: tr(item.settingsPath, "System Settings → Privacy & Security → Accessibility"),
      };
    case "input_monitoring":
      return {
        title: tr(item.title, "Input Monitoring"),
        description: tr(item.description, "Double-tap Command for Quick Dispatch and long-press right-click for Context Panel"),
        settingsPath: tr(item.settingsPath, "System Settings → Privacy & Security → Input Monitoring"),
      };
    case "notifications":
      return {
        title: tr(item.title, "System Notifications"),
        description: tr(item.description, "Desktop alerts for completed tasks, pending decisions, and errors"),
        settingsPath: tr(item.settingsPath, "System Settings → Notifications → Keyline"),
      };
    default:
      return {
        title: item.title,
        description: item.description,
        settingsPath: item.settingsPath,
      };
  }
}

function isDesktopPermissionsAvailable(): boolean {
  return !isWebShellDocument() && (typeof window === "undefined" || isTauri());
}

export function SystemPermissionsPreferences() {
  const { tr } = useI18n();
  const desktopAvailable = isDesktopPermissionsAvailable();
  const [snapshot, setSnapshot] = useState<SystemPermissionsSnapshot | null>(null);
  const [loading, setLoading] = useState(() => desktopAvailable);
  const [refreshing, setRefreshing] = useState(false);
  const [busyKind, setBusyKind] = useState<SystemPermissionKind | null>(null);
  const [error, setError] = useState("");
  const revRef = useRef(0);

  const refresh = useCallback((silent = false) => {
    if (!desktopAvailable) {
      setLoading(false);
      setRefreshing(false);
      return;
    }
    const rev = ++revRef.current;
    if (!silent) setRefreshing(true);
    void fetchSystemPermissions()
      .then((next) => {
        if (rev !== revRef.current) return;
        if (next) setSnapshot(next);
        setError("");
      })
      .catch((failure: unknown) => {
        if (rev !== revRef.current) return;
        setError(typeof failure === "string" ? failure : translate("无法读取系统权限状态。", "Unable to read system permission status."));
      })
      .finally(() => {
        if (rev === revRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      });
  }, [desktopAvailable]);

  useEffect(() => {
    if (!desktopAvailable) return;
    refresh(true);
    const onFocus = () => refresh(true);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [desktopAvailable, refresh]);

  const inputCaptureItems = useMemo(
    () => (snapshot?.items ?? []).filter((item) => item.group === "input_capture"),
    [snapshot?.items],
  );
  const systemInteractionItems = useMemo(
    () => (snapshot?.items ?? []).filter((item) => item.group === "system_interaction"),
    [snapshot?.items],
  );

  const totalCount = snapshot?.items.length ?? 0;
  const grantedCount = useMemo(
    () => (snapshot?.items ?? []).filter((item) => item.status === "granted").length,
    [snapshot?.items],
  );
  const allGranted = totalCount > 0 && grantedCount === totalCount;

  async function handleAction(item: SystemPermissionItem) {
    if (busyKind) return;
    setBusyKind(item.kind);
    setError("");
    try {
      const updated = await requestSystemPermission(item.kind);
      if (updated) setSnapshot(updated);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("无法执行授权操作。", "Unable to perform authorization action."));
    } finally {
      setBusyKind(null);
    }
  }

  async function handleOpenPane(kind: SystemPermissionKind) {
    if (busyKind) return;
    setBusyKind(kind);
    setError("");
    try {
      await openSystemPermissionSettings(kind);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("无法打开系统设置。", "Unable to open System Settings."));
    } finally {
      setBusyKind(null);
    }
  }

  function renderRow(item: SystemPermissionItem) {
    const status = statusLabel(item, tr);
    const copy = localizedPermissionCopy(item, tr);
    const isBusy = busyKind === item.kind;
    const isDirectRequest = item.status === "not_determined"
      && (item.kind === "microphone" || item.kind === "speech_recognition" || item.kind === "notifications");

    return (
      <div key={item.kind} className="perm-row" data-settings-target={"permission-" + item.kind}>
        <span className="perm-row-icon" data-tone={status.tone} aria-hidden="true">
          <PermissionGlyph kind={item.kind} size={15} />
        </span>
        <div className="perm-row-copy">
          <div className="perm-row-title">{copy.title}</div>
          <div className="perm-row-desc">{copy.description}</div>
        </div>
        <div className="perm-row-control">
          <span className="perm-status-pill" data-tone={status.tone}>
            <span className="perm-status-dot" aria-hidden="true" />
            <span>{status.text}</span>
          </span>
          {item.status !== "granted" && item.status !== "unsupported" && (
            isDirectRequest ? (
              <Button
                variant="capsule"
                disabled={Boolean(busyKind)}
                onClick={() => { void handleAction(item); }}
              >
                {isBusy ? tr("请求中…", "Requesting…") : tr("申请权限", "Request Access")}
              </Button>
            ) : (
              <Button
                variant="capsule"
                disabled={Boolean(busyKind)}
                title={copy.settingsPath}
                onClick={() => {
                  if (
                    item.kind === "accessibility"
                    || item.kind === "input_monitoring"
                    || item.kind === "screen_recording"
                  ) {
                    void handleAction(item);
                  } else {
                    void handleOpenPane(item.kind);
                  }
                }}
              >
                {isBusy ? tr("打开中…", "Opening…") : tr("前往设置 ↗", "Open Settings ↗")}
              </Button>
            )
          )}
        </div>
      </div>
    );
  }

  return (
    <section className="settings-page perm-settings-page" aria-labelledby="permissions-settings-heading">
      <SettingsHeading
        id="permissions-settings-heading"
        title={tr("系统权限", "System Permissions")}
      />

      {loading && !snapshot ? (
        <p className="settings-note" role="status">{tr("正在检测系统权限状态…", "Checking system permissions…")}</p>
      ) : snapshot && !snapshot.supported ? (
        <SettingsGroup>
          <div className="perm-summary-card">
            <div className="perm-summary-copy">
              <div className="perm-summary-title">{tr("由系统管理权限", "Permissions managed by the system")}</div>
              <div className="perm-summary-sub">{tr("Keyline 无法读取此设备上的授权状态。请在系统设置中查看相关权限。", "Keyline cannot read permission status on this device. Check the relevant permissions in system settings.")}</div>
            </div>
            <Button
              variant="capsule"
              size="small"
              disabled={refreshing}
              onClick={() => refresh(false)}
            >
              {refreshing ? tr("检测中…", "Checking…") : tr("刷新状态", "Refresh")}
            </Button>
          </div>
        </SettingsGroup>
      ) : snapshot ? (
        <>
          <SettingsGroup>
            <div className="perm-summary-card">
              <span className="perm-summary-badge" data-ready={allGranted || undefined} aria-hidden="true">
                {allGranted ? (
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m3.5 8.4 3 3 6-6.4" />
                  </svg>
                ) : (
                  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M8 2.2 13 4.2v3.7c0 3-2.1 5.3-5 6-2.9-.7-5-3-5-6V4.2L8 2.2Z" />
                  </svg>
                )}
              </span>
              <div className="perm-summary-copy">
                <div className="perm-summary-title">
                  {allGranted
                    ? tr("全部系统权限已就绪", "All system permissions are ready")
                    : tr("已授权 {granted} / {total} 项系统权限", "{granted} of {total} system permissions granted", { granted: grantedCount, total: totalCount })}
                </div>
                <div className="perm-summary-sub">
                  {allGranted
                    ? tr("语音输入、截屏与右键闪派、桌面提醒均可正常使用。", "Voice input, screenshot & right-click Quick Dispatch, and desktop alerts are ready to use.")
                    : tr("点击对应项即可申请或直达 macOS 隐私设置；开启后切回 Keyline 将自动刷新。", "Click any item to request access or open macOS Privacy settings; status refreshes automatically when you return to Keyline.")}
                </div>
              </div>
              <Button
                variant="capsule"
                size="small"
                disabled={refreshing}
                onClick={() => refresh(false)}
              >
                {refreshing ? tr("检测中…", "Checking…") : tr("刷新状态", "Refresh")}
              </Button>
            </div>
          </SettingsGroup>

          <SettingsGroup title={tr("语音与截屏", "Voice & Screen Capture")}>
            {inputCaptureItems.map(renderRow)}
          </SettingsGroup>

          <SettingsGroup title={tr("全局交互与提醒", "Global Interaction & Alerts")}>
            {systemInteractionItems.map(renderRow)}
          </SettingsGroup>
        </>
      ) : !error ? (
        <SettingsGroup>
          <div className="perm-summary-card">
            <div className="perm-summary-copy">
              <div className="perm-summary-title">{tr("仅桌面客户端需配置系统权限", "System permissions apply to the desktop app")}</div>
              <div className="perm-summary-sub">{tr("当前处于网页或受限环境，如需授权麦克风、录屏或辅助功能，请在电脑端 Keyline 中查看。", "You are viewing Keyline in a web or limited environment. Open the Keyline desktop app on your computer to manage microphone, screen recording, or accessibility access.")}</div>
            </div>
          </div>
        </SettingsGroup>
      ) : (
        <SettingsGroup>
          <div className="perm-summary-card">
            <div className="perm-summary-copy">
              <div className="perm-summary-title">{tr("未能读取系统权限状态", "Could not read system permission status")}</div>
              <div className="perm-summary-sub" role="alert">{error}</div>
            </div>
            <Button
              variant="capsule"
              size="small"
              disabled={refreshing}
              onClick={() => refresh(false)}
            >
              {refreshing ? tr("检测中…", "Checking…") : tr("重试", "Retry")}
            </Button>
          </div>
        </SettingsGroup>
      )}

      {error && snapshot && (
        <p className="settings-error keyline-error-text" role="alert">{error}</p>
      )}
    </section>
  );
}
