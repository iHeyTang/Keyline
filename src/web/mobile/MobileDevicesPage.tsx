import { useState } from "react";
import { deviceDisplayName, summarizeAvailableDeviceEngines } from "../../shared/cloud-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import type { CloudDevice } from "../cloud-bridge.ts";
import { MobileHandoffSheet } from "./MobileInstallGuide.tsx";
import { formatMobileTime, formatPlatformLabel } from "./mobile-helpers.ts";
import {
  BackChevronIcon,
  ComputerIcon,
  MobileBottomSheet,
  MobileNavBar,
  RefreshIcon,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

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
}: {
  store: MobileWorkspaceStore;
  onBack: () => void;
  onSelectComputer: (deviceId: string) => void;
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
  const title = tr("设备管理", "Devices");
  const remarkButton = (dev: CloudDevice) => store.supportsDeviceRemarks && (
    <button type="button" className="m-text-link-btn m-remark-btn"
      aria-label={tr("设置备注 · {name}", "Edit label · {name}", { name: deviceDisplayName(dev) })}
      onClick={() => setRemarkTarget(dev.deviceId)}>
      {dev.remark ? tr("修改备注", "Edit label") : tr("设置备注", "Add label")}
    </button>
  );

  return (
    <section className="m-pushed-page" aria-label={title}>
      <MobileNavBar
        title={title}
        left={
          <button type="button" className="m-nav-back-btn" onClick={onBack}>
            <BackChevronIcon />
            <span>{tr("返回", "Back")}</span>
          </button>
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
        <div className="m-scroll-pad">
          {/* Desktop Workstations */}
          <div className="m-section-head">
            <span>
              {tr("我的电脑 ({online}/{total})", "Workstations ({online}/{total})", {
                online: store.onlineWorkstations.length,
                total: store.workstations.length,
              })}
            </span>
          </div>
          <div className="m-list-group">
            {store.workstations.length === 0 ? (
              <div className="m-list-cell is-static">
                <ComputerIcon />
                <div className="m-cell-body">
                  <span className="m-cell-title">{tr("尚未连接电脑", "No Desktop Connected")}</span>
                  <span className="m-cell-sub" style={{ whiteSpace: "normal" }}>
                    {tr(
                      "在 Mac 或 Windows 打开 Keyline 并登录同一邮箱后，电脑将自动出现在这里。",
                      "Open Keyline Desktop on Mac or Windows and sign in with the same email.",
                    )}
                  </span>
                </div>
              </div>
            ) : (
              store.workstations.map((dev) => {
                const engines = summarizeAvailableDeviceEngines(dev as never);
                const agentCount = dev.capabilities?.agents?.length ?? 0;
                return (
                  <div key={dev.deviceId} className="m-list-cell is-static" style={{ alignItems: "flex-start" }}>
                    <span
                      className={`m-live-dot${dev.online ? "" : " is-off"}`}
                      style={{ marginTop: 7 }}
                    />
                    <div className="m-cell-body">
                      <div className="m-cell-top">
                        <span className="m-cell-title">{deviceDisplayName(dev)}</span>
                        <span className={`m-pill ${dev.online ? "is-ok" : "is-muted"}`}>
                          {dev.online ? tr("在线", "Online") : tr("离线", "Offline")}
                        </span>
                      </div>
                      {dev.remark && <span className="m-cell-sub m-device-original">{dev.name}</span>}
                      <span className="m-cell-sub">
                        {formatPlatformLabel(dev.platform)}
                        {agentCount > 0 ? ` · ${tr("{n} 位伙伴", "{n} Partners", { n: agentCount })}` : ""}
                        {!dev.online && dev.lastSeenAt ? ` · ${formatMobileTime(dev.lastSeenAt)}` : ""}
                      </span>
                      {engines.length > 0 && (
                        <div className="m-engine-chips">
                          {engines.map((eng) => (
                            <span key={eng} className="m-engine-chip">{eng}</span>
                          ))}
                        </div>
                      )}
                      <div className="m-device-actions">
                        {store.bridge.workstation?.deviceId === dev.deviceId
                          ? <span className="m-cell-sub">{tr("当前电脑", "Selected computer")}</span>
                          : store.bridge.workstationState !== "unsupported" && store.bridge.workstationState !== "error" && (
                            <button type="button" className="m-text-link-btn" onClick={() => onSelectComputer(dev.deviceId)}>
                              {tr("切换至这台电脑", "Use this computer")}
                            </button>
                          )}
                        {remarkButton(dev)}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="m-section-head">
            <span>{tr("登录会话 ({n})", "Active Sessions ({n})", { n: store.otherDevices.length })}</span>
            <button
              type="button"
              className="m-text-link-btn"
              onClick={() => setHandoffSheetOpen(true)}
            >
              {tr("60 秒同步到新端", "60s Sync Code")}
            </button>
          </div>
          {store.otherDevices.length > 0 && (
            <div className="m-list-group">
              {store.otherDevices.map((dev) => (
                <div key={dev.deviceId} className="m-list-cell is-static">
                  <div className="m-cell-body">
                    <div className="m-cell-top">
                      <span className="m-cell-title">{deviceDisplayName(dev)}</span>
                      {dev.isCurrentDevice ? (
                        <span className="m-pill is-muted">{tr("当前设备", "This Device")}</span>
                      ) : (
                        <button
                          type="button"
                          className="m-btn m-btn-danger-soft m-btn-sm"
                          onClick={() => setKickTarget(dev)}
                        >
                          {tr("下线", "Sign Out")}
                        </button>
                      )}
                    </div>
                    {dev.remark && <span className="m-cell-sub m-device-original">{dev.name}</span>}
                    <div className="m-device-actions">
                      <span className="m-cell-sub">
                        {formatPlatformLabel(dev.platform)} · {dev.online ? tr("在线", "Active") : formatMobileTime(dev.lastSeenAt)}
                      </span>
                      {remarkButton(dev)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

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
        <p style={{ margin: 0, fontSize: 14, color: "var(--m-text-2)", lineHeight: 1.5 }}>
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
    </section>
  );
}
