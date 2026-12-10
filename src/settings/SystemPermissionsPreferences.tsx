import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../packages/ui/index.js";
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

function statusLabel(item: SystemPermissionItem): { text: string; tone: "granted" | "pending" | "denied" | "muted" } {
  switch (item.status) {
    case "granted":
      return { text: "已授权", tone: "granted" };
    case "not_determined":
      return { text: "未授权", tone: "pending" };
    case "denied":
      return { text: "未开启", tone: "denied" };
    case "restricted":
      return { text: "受系统限制", tone: "denied" };
    default:
      return { text: "需在应用包内使用", tone: "muted" };
  }
}

export function SystemPermissionsPreferences() {
  const [snapshot, setSnapshot] = useState<SystemPermissionsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyKind, setBusyKind] = useState<SystemPermissionKind | null>(null);
  const [error, setError] = useState("");
  const revRef = useRef(0);

  const refresh = useCallback((silent = false) => {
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
        setError(typeof failure === "string" ? failure : "无法读取系统权限状态。");
      })
      .finally(() => {
        if (rev === revRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      });
  }, []);

  useEffect(() => {
    refresh(true);
    const onFocus = () => refresh(true);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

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
      setError(typeof failure === "string" ? failure : "无法执行授权操作。");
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
      setError(typeof failure === "string" ? failure : "无法打开系统设置。");
    } finally {
      setBusyKind(null);
    }
  }

  function renderRow(item: SystemPermissionItem) {
    const status = statusLabel(item);
    const isBusy = busyKind === item.kind;
    const isDirectRequest = item.status === "not_determined"
      && (item.kind === "microphone" || item.kind === "speech_recognition" || item.kind === "notifications");

    return (
      <div key={item.kind} className="perm-row">
        <span className="perm-row-icon" data-tone={status.tone} aria-hidden="true">
          <PermissionGlyph kind={item.kind} size={15} />
        </span>
        <div className="perm-row-copy">
          <div className="perm-row-title">{item.title}</div>
          <div className="perm-row-desc">{item.description}</div>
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
                {isBusy ? "请求中…" : "申请权限"}
              </Button>
            ) : (
              <Button
                variant="capsule"
                disabled={Boolean(busyKind)}
                title={item.settingsPath}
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
                {isBusy ? "打开中…" : "前往设置 ↗"}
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
        title="系统权限"
        actions={
          <Button
            variant="capsule"
            disabled={refreshing}
            onClick={() => refresh(false)}
          >
            {refreshing ? "检测中…" : "刷新状态"}
          </Button>
        }
      />

      {loading && !snapshot ? (
        <p className="settings-note" role="status">正在检测系统权限状态…</p>
      ) : snapshot && !snapshot.supported ? (
        <SettingsGroup>
          <div className="perm-summary-card">
            <span className="perm-summary-badge" data-ready="true" aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <path d="m3.5 8.4 3 3 6-6.4" />
              </svg>
            </span>
            <div className="perm-summary-copy">
              <div className="perm-summary-title">当前系统无需额外授权</div>
              <div className="perm-summary-sub">Keyline 各项能力已在当前平台就绪。</div>
            </div>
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
                  {allGranted ? "全部系统权限已就绪" : `已授权 ${grantedCount} / ${totalCount} 项系统权限`}
                </div>
                <div className="perm-summary-sub">
                  {allGranted
                    ? "语音输入、全局截屏、随境面板与桌面提醒均可正常使用。"
                    : "点击对应项即可申请或直达 macOS 隐私设置；开启后切回 Keyline 将自动刷新。"}
                </div>
              </div>
            </div>
          </SettingsGroup>

          <SettingsGroup title="语音与截屏">
            {inputCaptureItems.map(renderRow)}
          </SettingsGroup>

          <SettingsGroup title="全局交互与提醒">
            {systemInteractionItems.map(renderRow)}
          </SettingsGroup>
        </>
      ) : null}

      {error && (
        <p className="settings-error keyline-error-text" role="alert">{error}</p>
      )}
    </section>
  );
}
