import { useI18n } from "../shared/i18n";
import { deviceDisplayName } from "../shared/cloud-presentation";
import { cloudBridge, isDesktopWorkstationDevice, type CloudBridgeSnapshot } from "./cloud-bridge";
import { shortComputerName, type WorkspaceComputerMenu } from "../shared/workstation-presentation";

/** Keep selection in the existing navigation. An invalid target always requires a new choice. */
export function desktopComputerMenu(snapshot: CloudBridgeSnapshot, allowAutoOpen: boolean): WorkspaceComputerMenu | undefined {
  const { workstation, workstationState: state } = snapshot;
  if (state !== "choose" && state !== "selected" && state !== "unavailable") return;
  const options = snapshot.devices.filter(isDesktopWorkstationDevice);
  if (!options.length) return;
  return {
    activeId: workstation?.deviceId,
    shortName: workstation ? shortComputerName(workstation, options) : undefined,
    openInitially: allowAutoOpen && state === "choose",
    options,
    approvalDeviceIds: snapshot.approvalDeviceIds,
    select: id => cloudBridge.selectWorkstation(id),
  };
}

/** Only a condition that needs attention takes vertical space. */
export function WorkstationBar({ snapshot }: { snapshot: CloudBridgeSnapshot }) {
  const { tr, formatDateTime } = useI18n();
  const { workstation, workstationState: state, lastRecordAt } = snapshot;
  const hint = state === "entitlementError"
    ? tr("暂时无法确认个人云服务状态。", "Could not check your personal cloud subscription.")
    : state === "unsupported"
    ? tr("当前云服务不支持指定电脑，请联系管理员升级。", "This service needs an update to support computer selection.")
    : state === "error"
      ? tr("暂时无法读取电脑列表", "Unable to load computers")
      : state === "unavailable"
        ? tr("指定的电脑不可用，请重新选择。", "The requested computer is unavailable. Choose another.")
        : state === "none"
          ? tr("在电脑上登录同一账号即可连接。", "Sign in to Keyline on a computer with the same account.")
          : workstation && !workstation.online
            ? [
                tr("{name} 离线", "{name} is offline", { name: deviceDisplayName(workstation) }),
                snapshot.offlineRecordsReady && (lastRecordAt
                  ? tr("上次记录 {time}", "Saved {time}", { time: formatDateTime(lastRecordAt, { dateStyle: "short", timeStyle: "short" }) })
                  : tr("暂无保存的记录", "No saved records")),
                tr("新任务和消息等待这台电脑上线，审批和文件操作暂不可用。", "Tasks and messages wait for this computer. Approvals and files require it online."),
              ].filter(Boolean).join(" · ")
            : "";
  if (!hint) return null;
  return (
    <div className="kl-workstation" role="status" data-state={state}>
      <span>{hint}</span>
      {!workstation && (
        <button type="button" onClick={() => { void cloudBridge.refreshDevices(); }}>{tr("刷新", "Refresh")}</button>
      )}
    </div>
  );
}
