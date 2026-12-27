import { useI18n } from "../shared/i18n";
import { deviceDisplayName } from "../shared/cloud-presentation";
import { cloudBridge, isDesktopWorkstationDevice, type CloudBridgeSnapshot } from "./cloud-bridge";
import { ALL_WORKSTATIONS_ID, shortComputerName, type WorkspaceComputerMenu } from "../shared/workstation-presentation";

/** Keep selection in the existing navigation. Default to all devices when multiple computers exist. */
export function desktopComputerMenu(snapshot: CloudBridgeSnapshot, _allowAutoOpen: boolean): WorkspaceComputerMenu | undefined {
  const { workstation, workstationState: state } = snapshot;
  if (state !== "all" && state !== "choose" && state !== "selected" && state !== "unavailable") return;
  const options = snapshot.devices.filter(isDesktopWorkstationDevice);
  if (!options.length) return;
  const supportsAllOption = options.length > 1;
  const isAll = state === "all";
  const onlineCount = options.filter(d => d.online).length;
  return {
    activeId: isAll ? ALL_WORKSTATIONS_ID : workstation?.deviceId,
    shortName: isAll
      ? undefined
      : workstation ? shortComputerName(workstation, options) : undefined,
    openInitially: false,
    supportsAllOption,
    onlineCount,
    options,
    approvalDeviceIds: snapshot.approvalDeviceIds,
    select: id => cloudBridge.selectWorkstation(id),
  };
}

/** Only a condition that needs attention takes vertical space. */
export function WorkstationBar({ snapshot }: { snapshot: CloudBridgeSnapshot }) {
  const { tr } = useI18n();
  const { workstation, workstationState: state } = snapshot;
  const computers = snapshot.devices.filter(isDesktopWorkstationDevice);
  const allComputersOffline = state === "all" && computers.length > 0 && computers.every(d => !d.online);
  const hint = state === "entitlementError"
    ? tr("暂时无法确认个人云服务状态。", "Could not check your personal cloud subscription.")
    : state === "unsupported"
    ? tr("当前云服务不支持指定电脑，请联系管理员升级。", "This service needs an update to support computer selection.")
    : state === "error"
      ? tr("暂时无法读取电脑列表", "Unable to load computers")
      : state === "unavailable"
        ? tr("指定的电脑不可用，请重新选择或查看全部设备。", "The requested computer is unavailable. Choose another or view all computers.")
        : state === "none"
          ? tr("在电脑上登录同一账号即可连接。", "Sign in to Keyline on a computer with the same account.")
          : allComputersOffline
            ? tr(
                "全部电脑当前离线 · 已保留的本地缓存可只读查看，请在电脑上打开 Keyline 以实时连接。",
                "All computers are offline · Local read-only cache remains viewable. Open Keyline on a computer to connect live.",
              )
            : workstation && !workstation.online
              ? tr(
                  "{name} 离线 · 请在电脑上打开 Keyline 以实时连接，服务端不留存个人业务数据。",
                  "{name} is offline · Open Keyline on your computer to connect live. No personal data is retained on the server.",
                  { name: deviceDisplayName(workstation) },
                )
              : "";
  if (!hint) return null;
  return (
    <div className="kl-workstation" role="status" data-state={state}>
      <span>{hint}</span>
      {state === "unavailable" && computers.length > 1 && (
        <button type="button" onClick={() => { cloudBridge.selectAllWorkstations(); }}>
          {tr("查看全部设备", "View all computers")}
        </button>
      )}
      {!workstation && state !== "all" && (
        <button type="button" onClick={() => { void cloudBridge.refreshDevices(); }}>{tr("刷新", "Refresh")}</button>
      )}
    </div>
  );
}
