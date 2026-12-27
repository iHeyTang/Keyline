import { useState, type ReactNode } from "react";
import { deviceDisplayName, summarizeAvailableDeviceEngines } from "../../shared/cloud-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import type { CloudDevice } from "../cloud-bridge.ts";
import { MobileHandoffSheet } from "./MobileInstallGuide.tsx";
import { formatMobileTime, formatPlatformLabel } from "./mobile-helpers.ts";
import {
  BackChevronIcon,
  CheckIcon,
  ChevronRightIcon,
  ComputerIcon,
  MobileBottomSheet,
  MobileNavBar,
  RefreshIcon,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";
import "./mobile-device-settings.css";

function SessionIcon({ platform = "" }: { platform?: string }) {
  const handheld = /^(?:ios|ipados|android)(?:-web)?$/i.test(platform);
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {handheld ? (
        <>
          <rect x="5.2" y="2.2" width="9.6" height="15.6" rx="2" />
          <path d="M9 15h2" />
        </>
      ) : (
        <>
          <rect x="2.7" y="3.9" width="14.6" height="12.2" rx="2" />
          <path d="M2.7 7.6h14.6M6 5.8h.1" />
        </>
      )}
    </svg>
  );
}

function DeviceRow({ device, workstation, current, summary, actions }: {
  device: CloudDevice;
  workstation?: boolean;
  current?: boolean;
  summary?: {
    runningCount: number;
    matterCount: number;
    pendingApprovalCount: number;
    projectCount: number;
    agentCount: number;
    activeOrgName?: string;
    cachedAt?: number;
  };
  actions?: ReactNode;
}) {
  const { tr } = useI18n();
  const engines = workstation ? summarizeAvailableDeviceEngines(device as never) : [];
  const agentCount = workstation ? (summary?.agentCount || device.capabilities?.agents?.length || 0) : 0;
  return (
    <li className="m-device-row" data-selected={workstation && current ? "true" : undefined} aria-current={current || undefined}>
      <span className="m-device-glyph">
        {workstation ? <ComputerIcon /> : <SessionIcon platform={device.platform} />}
      </span>
      <div className="m-device-info">
        <div className="m-device-name">{deviceDisplayName(device)}</div>
        {device.remark && <div className="m-device-detail">{device.name}</div>}
        <div className="m-device-meta">
          {current && (
            <span className="m-device-current">
              <CheckIcon />
              {workstation ? tr("当前筛选", "Focused") : tr("当前设备", "This Device")}
            </span>
          )}
          <span className="m-device-presence">
            <span className={`m-live-dot${device.online ? "" : " is-off"}`} aria-hidden="true" />
            {device.online ? (workstation ? tr("在线", "Online") : tr("在线", "Active")) : tr("离线", "Offline")}
          </span>
          <span>{formatPlatformLabel(device.platform)}</span>
          {summary?.activeOrgName && <span>{summary.activeOrgName}</span>}
          {agentCount > 0 && <span>{tr("{n} 位伙伴", "{n} Partners", { n: agentCount })}</span>}
          {!device.online && device.lastSeenAt > 0 && <span>{formatMobileTime(device.lastSeenAt)}</span>}
        </div>
        {workstation && summary && (
          <div className="m-engine-chips m-device-engines">
            {device.online && summary.runningCount > 0 && (
              <span className="m-pill is-busy">{tr("{n} 进行中", "{n} running", { n: summary.runningCount })}</span>
            )}
            {summary.pendingApprovalCount > 0 && (
              <span className="m-pill is-warn">{tr("{n} 待审批", "{n} approvals", { n: summary.pendingApprovalCount })}</span>
            )}
            {summary.matterCount > 0 && (
              <span className="m-engine-chip">{tr("{n} 个任务", "{n} tasks", { n: summary.matterCount })}</span>
            )}
            {summary.projectCount > 0 && (
              <span className="m-engine-chip">{tr("{n} 个项目", "{n} projects", { n: summary.projectCount })}</span>
            )}
            {!device.online && summary.cachedAt && (
              <span className="m-pill is-muted">
                {tr("离线缓存 · {time}", "Cached · {time}", { time: formatMobileTime(summary.cachedAt) })}
              </span>
            )}
          </div>
        )}
        {engines.length > 0 && (
          <div className="m-engine-chips m-device-engines">
            {engines.map((engine) => <span key={engine} className="m-engine-chip">{engine}</span>)}
          </div>
        )}
        {actions && <div className="m-device-row-actions">{actions}</div>}
      </div>
    </li>
  );
}

function DeviceRemarkSheet({ device, store, onClose }: {
  device: CloudDevice;
  store: MobileWorkspaceStore;
  onClose: () => void;
}) {
  const { tr } = useI18n();
  const [value, setValue] = useState(device.remark ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const remark = value.trim();
  const unchanged = remark === (device.remark ?? "");
  const save = async () => {
    if (saving || unchanged) return;
    setSaving(true);
    setError("");
    try {
      await store.setDeviceRemark(device.deviceId, remark);
      store.showToast(remark ? tr("已保存设备备注", "Device label saved") : tr("已恢复设备原名", "Original device name restored"), "ok");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : tr("保存失败，请重试。", "Could not save. Please try again."));
      setSaving(false);
    }
  };
  return (
    <MobileBottomSheet open title={tr("设备备注", "Device label")} onClose={() => { if (!saving) onClose(); }}>
      <form className="m-device-remark" onSubmit={event => { event.preventDefault(); void save(); }}>
        <label className="m-field-label" htmlFor="m-device-remark">
          {tr("设备原名 · {name}", "Device name · {name}", { name: device.name })}
        </label>
        <input id="m-device-remark" className="m-input" autoFocus maxLength={32} autoComplete="off"
          aria-label={tr("设备备注", "Device label")} value={value} disabled={saving} enterKeyHint="done"
          placeholder={device.name} onChange={e => { setValue(e.target.value); setError(""); }} />
        <div className="m-device-remark-hint">
          <span>{tr("留空恢复原名，仅对本账号生效。", "Leave blank to use the original name. Only visible to you.")}</span>
          <span>{value.length}/32</span>
        </div>
        {error && <div role="alert">{error}</div>}
        <button type="submit" className="m-btn m-btn-primary" disabled={saving || unchanged}>
          {saving ? tr("正在保存…", "Saving…") : remark || !device.remark ? tr("保存", "Save") : tr("恢复原名", "Restore name")}
        </button>
      </form>
    </MobileBottomSheet>
  );
}

export function MobileDevicesPage({
  store,
  onBack,
  onSelectComputer,
  onSelectAllDevices,
  onDispatchToDevice,
  isRootTab = false,
}: {
  store: MobileWorkspaceStore;
  onBack?: () => void;
  onSelectComputer: (deviceId: string) => void;
  onSelectAllDevices?: () => void;
  onDispatchToDevice?: (deviceId: string) => void;
  isRootTab?: boolean;
}) {
  const { tr } = useI18n();
  const [handoffSheetOpen, setHandoffSheetOpen] = useState(false);
  const [kickTarget, setKickTarget] = useState<CloudDevice | null>(null);
  const [remarkTarget, setRemarkTarget] = useState<string | null>(null);
  const editing = store.supportsDeviceRemarks && store.bridge.devices.find(dev => dev.deviceId === remarkTarget);
  const [busyAction, setBusyAction] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await store.refreshDevices();
      await store.refreshWorkspace({ silent: true });
    } finally {
      setRefreshing(false);
    }
  };

  const handleConfirmKick = async () => {
    if (!kickTarget) return;
    setBusyAction(true);
    try {
      await store.kickDevice(kickTarget);
      setKickTarget(null);
    } catch (err) {
      store.showToast(
        err instanceof Error ? err.message : tr("下线设备失败", "Failed to sign out device"),
        "error",
      );
    } finally {
      setBusyAction(false);
    }
  };
  const title = isRootTab ? tr("设备", "Devices") : tr("设备管理", "Devices");
  const currentWorkstation = store.isAllDevicesMode ? undefined : store.bridge.workstation?.deviceId;
  const canSelectWorkstation = ["all", "selected", "choose", "unavailable"].includes(store.bridge.workstationState);
  const workstations = [...store.workstations].sort((a, b) =>
    Number(b.deviceId === currentWorkstation) - Number(a.deviceId === currentWorkstation)
    || Number(b.online) - Number(a.online),
  );
  const sessions = [...store.otherDevices].sort((a, b) =>
    Number(Boolean(b.isCurrentDevice)) - Number(Boolean(a.isCurrentDevice)),
  );
  const remarkButton = (dev: CloudDevice) => store.supportsDeviceRemarks && (
    <button type="button" className="m-device-action"
      aria-label={tr("设置备注 · {name}", "Edit label · {name}", { name: deviceDisplayName(dev) })}
      onClick={() => setRemarkTarget(dev.deviceId)}>
      {dev.remark ? tr("修改备注", "Edit label") : tr("设置备注", "Add label")}
    </button>
  );

  const content = (
    <div className={isRootTab ? "m-tab-pad m-account-content" : "m-scroll-pad m-account-content"}>
      <section className="m-device-section" aria-labelledby="m-device-workstations">
        <div className="m-device-toolbar">
          <h2 id="m-device-workstations" className="m-device-heading">
            {tr("我的电脑 ({online}/{total})", "Workstations ({online}/{total})", {
              online: store.onlineWorkstations.length,
              total: workstations.length,
            })}
          </h2>
          {workstations.length > 1 && !store.isAllDevicesMode && onSelectAllDevices && (
            <button type="button" className="m-device-action is-select" onClick={onSelectAllDevices}>
              {tr("恢复全部设备视图", "Show all computers")}
            </button>
          )}
        </div>
        <ul className="m-device-list">
          {workstations.length === 0 ? (
            <li className="m-device-row">
              <span className="m-device-glyph"><ComputerIcon /></span>
              <div className="m-device-info">
                <div className="m-device-name">{tr("尚未连接电脑", "No Desktop Connected")}</div>
                <div className="m-device-detail">
                  {tr(
                    "在 Mac 或 Windows 打开 Keyline 并登录同一邮箱后，电脑将自动出现在这里。",
                    "Open Keyline Desktop on Mac or Windows and sign in with the same email.",
                  )}
                </div>
              </div>
            </li>
          ) : workstations.map((dev) => {
            const current = dev.deviceId === currentWorkstation;
            const canSelect = !current && canSelectWorkstation;
            const summary = store.deviceSummaries?.[dev.deviceId];
            return (
              <DeviceRow key={dev.deviceId} device={dev} workstation current={current} summary={summary}
                actions={(canSelect || onDispatchToDevice || store.supportsDeviceRemarks) && (
                  <>
                    {canSelect && (
                      <button type="button" className="m-device-action is-select" onClick={() => onSelectComputer(dev.deviceId)}>
                        {tr("只看此电脑", "Focus computer")}
                      </button>
                    )}
                    {onDispatchToDevice && dev.online && (
                      <button type="button" className="m-device-action" onClick={() => onDispatchToDevice(dev.deviceId)}>
                        {tr("派发任务", "New task")}
                      </button>
                    )}
                    {remarkButton(dev)}
                  </>
                )}
              />
            );
          })}
        </ul>
      </section>

      <section className="m-device-section" aria-labelledby="m-device-sessions">
        <div className="m-device-toolbar">
          <h2 id="m-device-sessions" className="m-device-heading">
            {tr("登录会话 ({n})", "Active Sessions ({n})", { n: sessions.length })}
          </h2>
          <button type="button" className="m-device-action m-device-handoff" onClick={() => setHandoffSheetOpen(true)}>
            {tr("60 秒同步到新端", "60s Sync Code")}
            <ChevronRightIcon />
          </button>
        </div>
        <ul className="m-device-list">
          {sessions.length === 0 ? (
            <li className="m-device-row">
              <span className="m-device-glyph"><SessionIcon /></span>
              <div className="m-device-info">
                <div className="m-device-name">{tr("暂无登录会话", "No Login Sessions")}</div>
              </div>
            </li>
          ) : sessions.map((dev) => (
            <DeviceRow key={dev.deviceId} device={dev} current={dev.isCurrentDevice}
              actions={(!dev.isCurrentDevice || store.supportsDeviceRemarks) && (
                <>
                  {remarkButton(dev)}
                  {!dev.isCurrentDevice && (
                    <button type="button" className="m-device-action is-sign-out" onClick={() => setKickTarget(dev)}>
                      {tr("下线", "Sign Out")}
                    </button>
                  )}
                </>
              )}
            />
          ))}
        </ul>
      </section>
    </div>
  );

  const sheets = (
    <>
      {editing && <DeviceRemarkSheet key={editing.deviceId} device={editing} store={store} onClose={() => setRemarkTarget(null)} />}

      {/* 60s Cross-Device Sync Code Sheet */}
      <MobileHandoffSheet
        open={handoffSheetOpen}
        onClose={() => setHandoffSheetOpen(false)}
        onToast={store.showToast}
      />

      {/* Confirm Kick Device Sheet */}
      <MobileBottomSheet
        open={Boolean(kickTarget)}
        title={tr("下线该设备？", "Sign Out Device?")}
        onClose={() => setKickTarget(null)}
      >
        <p className="m-device-confirm-copy">
          {tr("将强制下线「{name}」，该设备需重新验证登录。", "“{name}” will be signed out and must sign in again.", {
            name: kickTarget ? deviceDisplayName(kickTarget) : "",
          })}
        </p>
        <button
          type="button"
          className="m-btn m-btn-danger m-btn-block"
          disabled={busyAction}
          onClick={() => { void handleConfirmKick(); }}
        >
          {busyAction ? <span className="m-spinner is-sm" /> : tr("确认下线", "Sign Out Device")}
        </button>
        <button
          type="button"
          className="m-btn m-btn-secondary m-btn-block"
          onClick={() => setKickTarget(null)}
        >
          {tr("取消", "Cancel")}
        </button>
      </MobileBottomSheet>
    </>
  );

  if (isRootTab) {
    return (
      <>
        <MobileNavBar
          title={title}
          subtitle={workstations.length > 0
            ? tr("{online}/{total} 台电脑在线", "{online}/{total} workstations online", {
                online: store.onlineWorkstations.length,
                total: workstations.length,
              })
            : null}
          right={
            <button
              type="button"
              className="m-nav-icon-btn"
              aria-label={tr("刷新设备状态", "Refresh devices")}
              disabled={refreshing}
              onClick={() => { void handleRefresh(); }}
            >
              <RefreshIcon spinning={refreshing} />
            </button>
          }
        />
        {content}
        {sheets}
      </>
    );
  }

  return (
    <section className="m-pushed-page m-account-page" aria-label={title}>
      <MobileNavBar
        title={title}
        left={
          onBack && (
            <button type="button" className="m-nav-back-btn" onClick={onBack}>
              <BackChevronIcon />
              <span>{tr("返回", "Back")}</span>
            </button>
          )
        }
        right={
          <button
            type="button"
            className="m-nav-icon-btn"
            aria-label={tr("刷新设备状态", "Refresh devices")}
            disabled={refreshing}
            onClick={() => { void handleRefresh(); }}
          >
            <RefreshIcon spinning={refreshing} />
          </button>
        }
      />
      <div className="m-scroll">
        {content}
      </div>
      {sheets}
    </section>
  );
}
