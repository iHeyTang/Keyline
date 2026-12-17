import {
  formatCloudRegionLabel,
  formatCloudWsStatusLabel,
  pickOnlinePeerWorkstations,
  type CloudStatusSnapshotView,
} from "../shared/cloud-presentation.ts";

export type SidebarAccountPresenceTone = "online" | "connecting" | "offline";
export type SidebarAccountSubtitleTone = "warn" | "online" | "muted";

export interface SidebarAccountGuestPresentation {
  signedIn: false;
  title: string;
  subtitle: string;
  tooltip: string;
}

export interface SidebarAccountSignedInPresentation {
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

export type SidebarAccountDockPresentation =
  | SidebarAccountGuestPresentation
  | SidebarAccountSignedInPresentation;

export function describeSidebarAccountDock(
  cloudStatus: CloudStatusSnapshotView | null | undefined,
): SidebarAccountDockPresentation {
  if (!cloudStatus?.signedIn || !cloudStatus.user) {
    return {
      signedIn: false,
      title: "登录账号",
      subtitle: "云同步 · 异机协同",
      tooltip: "登录或注册 Keyline 账号，开启云同步与同事工位协同",
    };
  }

  const displayName = (cloudStatus.user.displayName || cloudStatus.user.email || "Keyline 用户").trim();
  const email = cloudStatus.user.email || "";
  const initial = (displayName || email || "K").slice(0, 1).toUpperCase() || "K";
  const regionLabel = formatCloudRegionLabel(cloudStatus.user.region);
  const deviceName = cloudStatus.deviceName || "当前设备";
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
    subtitle = `${pendingApprovalCount} 项异机审批待处理`;
    subtitleTone = "warn";
  } else if (presenceTone === "online" && onlinePeers.length > 0) {
    subtitle = `在线 · ${onlinePeers.length} 台同事工位`;
    subtitleTone = "online";
  } else if (presenceTone === "online") {
    subtitle = "云端已连接";
    subtitleTone = "muted";
  } else if (presenceTone === "connecting") {
    subtitle = "正在连接云端…";
    subtitleTone = "muted";
  }

  const tooltipParts = [displayName, presenceLabel];
  if (onlinePeers.length > 0) tooltipParts.push(`${onlinePeers.length} 台在线同事工位`);
  if (pendingApprovalCount > 0) tooltipParts.push(`${pendingApprovalCount} 项待审批`);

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
    onlinePeerNames: onlinePeers.map((d) => d.name).filter(Boolean),
    pendingApprovalCount,
    subtitle,
    subtitleTone,
    tooltip: tooltipParts.join(" · "),
  };
}
