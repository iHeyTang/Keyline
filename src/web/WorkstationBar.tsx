import { useI18n } from "../shared/i18n";
import { cloudBridge, isDesktopWorkstationDevice, type CloudBridgeSnapshot } from "./cloud-bridge";

/** Personal work follows the selected computer. Account and team services are independent. */
export function WorkstationBar({ snapshot }: { snapshot: CloudBridgeSnapshot }) {
  const { tr, formatDateTime } = useI18n();
  const { workstation, workstationState: state, lastRecordAt } = snapshot;
  const options = snapshot.devices.filter(isDesktopWorkstationDevice);
  const canChoose = options.length > 0 && state !== "unsupported" && state !== "error";
  const label = tr("选择电脑", "Choose a computer");
  const hint = state === "unsupported"
    ? tr("当前云服务不支持指定电脑，请联系管理员升级。", "This service needs an update to support computer selection.")
    : state === "error"
      ? tr("暂时无法读取电脑列表", "Unable to load computers")
      : state === "unavailable"
        ? tr("指定的电脑不可用，请重新选择。", "The requested computer is unavailable. Choose another.")
        : state === "none"
          ? tr("在电脑上登录同一账号即可连接。", "Sign in to Keyline on a computer with the same account.")
          : workstation && !workstation.online
            ? [
                lastRecordAt
                  ? tr("上次记录 {time}", "Saved {time}", { time: formatDateTime(lastRecordAt, { dateStyle: "short", timeStyle: "short" }) })
                  : tr("暂无保存的记录", "No saved records"),
                tr("新任务和消息等待这台电脑上线，审批和文件操作暂不可用。", "Tasks and messages wait for this computer. Approvals and files require it online."),
              ].join(" · ")
            : "";
  return (
    <div className="kl-workstation" data-state={state}>
      {canChoose && (
        <label>
          <span className="kl-workstation-dot" data-online={Boolean(workstation?.online)} />
          <select
            aria-label={label}
            value={workstation?.deviceId ?? ""}
            onChange={event => cloudBridge.selectWorkstation(event.target.value)}
          >
            {!workstation && <option value="" disabled>{label}</option>}
            {options.map(device => (
              <option key={device.deviceId} value={device.deviceId}>
                {device.name} · {device.online ? tr("在线", "Online") : tr("离线", "Offline")}
              </option>
            ))}
          </select>
        </label>
      )}
      {hint && <span role="status">{hint}</span>}
      {!workstation && state !== "choose" && (
        <button type="button" onClick={() => { void cloudBridge.refreshDevices(); }}>{tr("刷新", "Refresh")}</button>
      )}
    </div>
  );
}
