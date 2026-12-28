import {
  deviceDisplayName,
  isRemoteAccessBlocked,
  otherComputers,
  type CloudDeviceView,
  type CloudStatusSnapshotView,
  type CloudWsStatusView,
} from "./cloud-presentation.ts";
import { tr } from "./i18n.ts";

export const ALL_WORKSTATIONS_ID = "__all__";

export interface WorkspaceComputerMenu {
  activeId?: string;
  shortName?: string;
  openInitially: boolean;
  supportsAllOption?: boolean;
  onlineCount?: number;
  options: Pick<CloudDeviceView, "deviceId" | "name" | "remark" | "online" | "lastSeenAt">[];
  approvalDeviceIds: ReadonlySet<string>;
  select: (id: string) => void;
  openInBrowser?: () => Promise<void>;
  // Only the native app has a local workspace independent of the cloud connection.
  localId?: string;
  localStatus?: CloudWsStatusView | "signed-out" | "local";
}

type ComputerName = { name: string; remark?: string };

// Keep the full name in menus. On narrow title bars, a unique location is
// easier to recognize than the same truncated hardware name on every Mac.
function locationLabel(name: string): string {
  return name.trim().replace(/(?:\s+|的)(?:MacBook(?: Pro| Air)?|Mac (?:mini|Studio|Pro)|iMac|Windows(?: PC)?|PC)$/i, "").trim();
}

export function shortComputerName(device: ComputerName, peers: readonly ComputerName[]): string {
  const name = deviceDisplayName(device);
  if (device.remark?.trim() || peers.length === 1) return name;
  const short = locationLabel(name);
  if (!short || peers.filter(peer => locationLabel(deviceDisplayName(peer)).toLowerCase() === short.toLowerCase()).length > 1) {
    return name;
  }
  return short;
}

// The local computer remains available during startup, sign-out and reconnects.
// Opening another computer must not change the local workspace or dispatch target.
export function nativeComputerMenu(
  status: CloudStatusSnapshotView | null,
  openRemote: (device: CloudDeviceView) => void,
  remote?: { deviceId: string; returnLocal: () => void; returnAll?: () => void },
  localScope?: { activeScope: "all" | "local"; selectScope: (scope: "all" | "local") => void },
): WorkspaceComputerMenu {
  const account = status?.signedIn ? status : null;
  const current = account?.devices?.find(device => device.deviceId === account.deviceId);
  const local = {
    deviceId: status?.deviceId || "local",
    name: status?.deviceName?.trim() || current?.name || tr("本机", "This computer"),
    remark: current?.remark,
    online: account?.wsStatus === "connected",
    lastSeenAt: 0,
  };
  const remoteBlocked = isRemoteAccessBlocked(account);
  const peers = account && !remoteBlocked ? otherComputers(account) : [];
  const options = [local, ...peers];
  const supportsAllOption = peers.length > 0;
  const isAll = !remote && supportsAllOption && localScope?.activeScope !== "local";
  const active = isAll ? undefined : remote ? peers.find(peer => peer.deviceId === remote.deviceId) : local;
  const onlineCount = options.filter(device => device.deviceId === local.deviceId || device.online).length;
  return {
    localId: local.deviceId,
    activeId: isAll ? ALL_WORKSTATIONS_ID : active?.deviceId,
    shortName: isAll ? tr("全部设备", "All computers") : active && shortComputerName(active, options),
    openInitially: false,
    supportsAllOption,
    onlineCount,
    options,
    approvalDeviceIds: new Set(remoteBlocked ? [] : account?.remotePendingApprovals?.map(a => a.requestDeviceId)),
    localStatus: account?.wsStatus ?? (status ? "signed-out" : "local"),
    select: id => {
      if (id === ALL_WORKSTATIONS_ID) {
        if (remote) {
          if (remote.returnAll) remote.returnAll();
          else remote.returnLocal();
        } else {
          localScope?.selectScope("all");
        }
        return;
      }
      if (id === active?.deviceId && !isAll) return;
      if (id === local.deviceId) {
        if (remote) {
          localScope?.selectScope("local");
          remote.returnLocal();
        } else {
          localScope?.selectScope("local");
        }
        return;
      }
      const target = peers.find(device => device.deviceId === id);
      if (target) openRemote(target);
    },
  };
}
