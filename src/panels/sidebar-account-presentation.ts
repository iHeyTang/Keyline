import {
  deviceDisplayName,
  deviceNameForId,
  formatCloudRegionLabel,
  formatCloudWsStatusLabel,
  pickOnlinePeerWorkstations,
  type CloudStatusSnapshotView,
} from "../shared/cloud-presentation.ts";
import { tr } from "../shared/i18n.ts";

export type SidebarAccountPresenceTone = "online" | "connecting" | "offline";
export type SidebarAccountSubtitleTone = "warn" | "online" | "muted";

export interface SidebarAccountDockPresentation {
  signedIn: true;
  displayName: string;
  email: string;
  initial: string;
  regionLabel: string;
  deviceName: string;
  presenceTone: SidebarAccountPresenceTone;
  presenceLabel: string;
  onlinePeerCount: number;
  onlinePeerNames: string[];
  pendingApprovalCount: number;
  subtitle: string;
  subtitleTone: SidebarAccountSubtitleTone;
  tooltip: string;
}

export function shouldShowSidebarAccountDock(
  cloudStatus: CloudStatusSnapshotView | null | undefined,
): boolean {
  return Boolean(cloudStatus?.signedIn && cloudStatus.user);
}

export function describeSidebarAccountDock(
  cloudStatus: CloudStatusSnapshotView | null | undefined,
): SidebarAccountDockPresentation | null {
  if (!shouldShowSidebarAccountDock(cloudStatus) || !cloudStatus?.user) {
    return null;
  }

  const displayName = (cloudStatus.user.displayName || cloudStatus.user.email || tr("Keyline 用户", "Keyline User")).trim();
  const email = cloudStatus.user.email || "";
  const initial = (displayName || email || "K").slice(0, 1).toUpperCase() || "K";
  const regionLabel = formatCloudRegionLabel(cloudStatus.user.region);
  const deviceName = deviceNameForId(cloudStatus, cloudStatus.deviceId, cloudStatus.deviceName || tr("当前设备", "This device"));
  const onlinePeers = pickOnlinePeerWorkstations(cloudStatus.devices ?? []);
  const pendingApprovalCount = cloudStatus.remotePendingApprovals?.length ?? 0;

  const presenceTone: SidebarAccountPresenceTone =
    cloudStatus.wsStatus === "connected"
      ? "online"
      : cloudStatus.wsStatus === "connecting" || cloudStatus.wsStatus === "reconnecting"
        ? "connecting"
        : "offline";

  const presenceLabel = formatCloudWsStatusLabel(cloudStatus.wsStatus ?? "disconnected");

  let subtitle = email || presenceLabel;
  let subtitleTone: SidebarAccountSubtitleTone = "muted";

  if (pendingApprovalCount > 0) {
    subtitle = tr(
      "{count} 项异机审批待处理",
      pendingApprovalCount === 1
        ? "{count} remote approval pending"
        : "{count} remote approvals pending",
      { count: pendingApprovalCount },
    );
    subtitleTone = "warn";
  } else if (presenceTone === "online" && onlinePeers.length > 0) {
    subtitle = tr(
      "在线 · {count} 台其他电脑",
      onlinePeers.length === 1
        ? "Online · {count} peer workstation"
        : "Online · {count} peer workstations",
      { count: onlinePeers.length },
    );
    subtitleTone = "online";
  } else if (presenceTone === "online") {
    subtitle = tr("云端已连接", "Cloud connected");
    subtitleTone = "muted";
  } else if (presenceTone === "connecting") {
    subtitle = tr("正在连接云端…", "Connecting to cloud…");
    subtitleTone = "muted";
  }

  const tooltipParts = [displayName, presenceLabel];
  if (onlinePeers.length > 0) {
    tooltipParts.push(
      tr(
        "{count} 台其他电脑在线",
        onlinePeers.length === 1
          ? "{count} online peer workstation"
          : "{count} online peer workstations",
        { count: onlinePeers.length },
      ),
    );
  }
  if (pendingApprovalCount > 0) {
    tooltipParts.push(
      tr(
        "{count} 项待审批",
        pendingApprovalCount === 1
          ? "{count} pending approval"
          : "{count} pending approvals",
        { count: pendingApprovalCount },
      ),
    );
  }

  return {
    signedIn: true,
    displayName,
    email,
    initial,
    regionLabel,
    deviceName,
    presenceTone,
    presenceLabel,
    onlinePeerCount: onlinePeers.length,
    onlinePeerNames: onlinePeers.map(deviceDisplayName).filter(Boolean),
    pendingApprovalCount,
    subtitle,
    subtitleTone,
    tooltip: tooltipParts.join(" · "),
  };
}
