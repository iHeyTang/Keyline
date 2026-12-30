import { tr } from "./i18n.ts";

export const FREE_REMOTE_ACCESS_CAPABILITY = "free_remote_access.v1";

const PERSONAL_CLOUD_RPC_METHODS = new Set([
  "artifact_read",
  "workspace_file_read",
  "run_tool_image_read",
  "space_peer_capture",
]);

const ATTACHMENT_CARRYING_RPC_METHODS = new Set([
  "send",
  "matter_create",
  "matter_instruct",
]);

export function isPersonalCloudWorkspaceRpc(method: string, args?: Record<string, unknown>): boolean {
  const clean = method.trim();
  if (PERSONAL_CLOUD_RPC_METHODS.has(clean)) return true;
  if (ATTACHMENT_CARRYING_RPC_METHODS.has(clean) && Array.isArray(args?.attachments) && args.attachments.length > 0) {
    return true;
  }
  return false;
}

export function personalCloudFileTransferMessage(): string {
  return tr(
    "远程附件上传与文件/产物传输需开通个人云服务。",
    "Personal Cloud is required for cross-device attachments and remote file/artifact transfers.",
  );
}

export function isRemoteAccessBlocked(
  status: { personalCloudEnabled?: boolean; freeRemoteAccess?: boolean } | null | undefined,
): boolean {
  return status?.personalCloudEnabled === false && status.freeRemoteAccess !== true;
}

export interface CloudRegionRoutingView {
  region: string;
  apiBaseUrl: string;
  wsUrl: string;
  storageEndpoint: string;
}

export interface CloudRegistrationPolicyView {
  allowPublicRegistration: boolean;
  inviteCodeRequired: boolean;
  emailAllowlistActive: boolean;
}

export interface CloudUserView {
  id: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  plan: string;
  region: string;
}

export function resolveCloudAvatarUrl(
  serverUrl?: string | null,
  avatarUrl?: string | null,
): string | undefined {
  const clean = typeof avatarUrl === "string" ? avatarUrl.trim() : "";
  if (!clean) return undefined;
  if (/^(?:https?:\/\/|data:image\/)/i.test(clean)) return clean;
  if (clean.startsWith("/") && !clean.startsWith("//")) {
    const base = typeof serverUrl === "string" ? serverUrl.trim() : "";
    if (!base) return clean;
    try {
      return new URL(clean, base).toString();
    } catch {
      return clean;
    }
  }
  return undefined;
}

export interface CloudDeviceEngineCap {
  id: string;
  name: string;
  preset?: string;
  kind: string;
  available: boolean;
  detectedVersion?: string;
}

export interface CloudDeviceView {
  deviceId: string;
  name: string;
  remark?: string;
  platform: string;
  arch: string;
  appVersion: string;
  capabilities?: {
    engines?: CloudDeviceEngineCap[];
    projects?: Array<{ id: string; name: string; hasLocalCwd: boolean }>;
    supportsWorkstation?: boolean;
    isWebClient?: boolean;
    appVersion?: string;
    hostMode?: "desktop" | "headless";
    remoteAdminEnabled?: boolean;
  };
  online: boolean;
  lastSeenAt: number;
  isCurrentDevice?: boolean;
}

export interface CloudRemoteApprovalView {
  approvalId: string;
  requestDeviceId: string;
  requestDeviceName: string;
  channelId?: string;
  taskId?: string;
  rootTaskId?: string;
  agentId?: string;
  agentName?: string;
  actionKind: string;
  title: string;
  summary: string;
  detail?: Record<string, unknown>;
  options?: Array<{ id: string; label: string; description?: string; tone?: string; recommended?: boolean }>;
  status: "pending" | "approved" | "rejected" | "expired";
  createdAt: number;
}

export interface CloudRemoteWorkstationRunView {
  dispatchId: string;
  targetDeviceId: string;
  targetDeviceName: string;
  channelId?: string;
  agentId?: string;
  prompt: string;
  phase: "dispatching" | "started" | "delta" | "thinking" | "tool" | "completed" | "failed" | "stopped";
  text: string;
  thinking?: string;
  toolName?: string;
  error?: string;
  startedAt: number;
  updatedAt: number;
}

export type CloudWsStatusView = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface CloudStatusSnapshotView {
  workstationId?: string;
  supportsDeviceRemarks?: boolean;
  supportsUserProfile?: boolean;
  supportsPersonalSharing?: boolean;
  personalCloudEnabled?: boolean;
  freeRemoteAccess?: boolean;
  signedIn: boolean;
  serverUrl: string;
  defaultServerUrl: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  arch: string;
  user: CloudUserView | null;
  regionRouting: CloudRegionRoutingView | null;
  wsStatus: CloudWsStatusView;
  latestSyncSeq?: number;
  devices: CloudDeviceView[];
  remotePendingApprovals: CloudRemoteApprovalView[];
  activeRemoteRuns?: CloudRemoteWorkstationRunView[];
  oauthProviders: Array<{ provider: "github" | "google"; configured: boolean }>;
  registrationPolicy?: CloudRegistrationPolicyView;
  sessionEndedReason?: string;
  lastError?: string;
}

export interface PartnerEngineConsistencyView {
  agentId: string;
  agentName: string;
  status: "ready" | "unbound" | "missing_remote_available" | "missing_local_only";
  primaryProviderId: string;
  primaryProviderName: string;
  primaryPreset?: string;
  silentDowngradeBlocked: boolean;
  canInstallLocally: boolean;
  matchingRemoteDevices: Array<{
    deviceId: string;
    deviceName: string;
    platform: string;
    engineId: string;
    engineName: string;
    enginePreset?: string;
  }>;
  localAlternatives: Array<{
    id: string;
    name: string;
    preset?: string;
  }>;
  message: string;
}

export function formatCloudWsStatusLabel(status: CloudWsStatusView): string {
  switch (status) {
    case "connected":
      return tr("实时在线", "Connected");
    case "connecting":
      return tr("正在连接…", "Connecting…");
    case "reconnecting":
      return tr("正在重连…", "Reconnecting…");
    default:
      return tr("未连接", "Disconnected");
  }
}

export function formatCloudRegionLabel(region?: string | null): string {
  const clean = (region ?? "").trim().toLowerCase();
  if (!clean) return tr("默认区域", "Default Region");
  const map: Record<string, string> = {
    "cn-hangzhou": tr("国内 · 杭州", "China · Hangzhou"),
    "cn-shanghai": tr("国内 · 上海", "China · Shanghai"),
    "cn-beijing": tr("国内 · 北京", "China · Beijing"),
    "cn-shenzhen": tr("国内 · 深圳", "China · Shenzhen"),
    "cn-hongkong": tr("香港节点", "Hong Kong"),
    "global-us": tr("海外 · 美国", "Global · US"),
    "us-west": tr("海外 · 美西", "Global · US West"),
    "eu-central": tr("海外 · 欧洲", "Global · Europe"),
    "ap-singapore": tr("海外 · 新加坡", "Global · Singapore"),
  };
  return map[clean] ?? region!.trim();
}

export function deviceDisplayName(device: Pick<CloudDeviceView, "name" | "remark">): string {
  return device.remark?.trim() || device.name;
}

export function deviceNameForId(
  status: Pick<CloudStatusSnapshotView, "devices"> | null,
  deviceId: string | undefined,
  fallback: string,
): string {
  const device = status?.devices?.find(d => d.deviceId === deviceId);
  return device ? deviceDisplayName(device) : fallback;
}

export function isDesktopWorkstationDevice(d: Pick<CloudDeviceView, "platform" | "isCurrentDevice"> & {
  capabilities?: Pick<NonNullable<CloudDeviceView["capabilities"]>, "supportsWorkstation" | "isWebClient">;
}): boolean {
  return !d.isCurrentDevice && d.capabilities?.supportsWorkstation !== false && !d.capabilities?.isWebClient
    && !/web$|^(?:android|ios|ipados)$/i.test(d.platform);
}

export function otherComputers(account: { devices: readonly CloudDeviceView[] | null; deviceId?: string }): CloudDeviceView[] {
  return (account.devices ?? []).filter(d => d.deviceId !== account.deviceId && isDesktopWorkstationDevice(d))
    .sort((a, b) => Number(b.online) - Number(a.online) || (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
}

export function pickOnlinePeerWorkstations(devices: readonly CloudDeviceView[]): CloudDeviceView[] {
  return otherComputers({ devices }).filter(d => d.online);
}

export function summarizeAvailableDeviceEngines(device: CloudDeviceView): string[] {
  const engines = device.capabilities?.engines ?? [];
  return engines
    .filter((e) => e.available)
    .map((e) => e.name?.trim() || e.preset?.toUpperCase() || e.id)
    .filter(Boolean)
    .slice(0, 6);
}

export function evaluateLocalEngineConsistencyClient(params: {
  agent: { id: string; name: string; runtimeProviderId: string };
  localProviders: ReadonlyArray<{ id: string; name: string; preset?: string; available: boolean }>;
  remoteDevices: readonly CloudDeviceView[];
}): PartnerEngineConsistencyView {
  const primaryId = (params.agent.runtimeProviderId ?? "").trim();
  const localAlternatives = params.localProviders
    .filter((p) => p.available)
    .map((p) => ({ id: p.id, name: p.name, ...(p.preset ? { preset: p.preset } : {}) }));

  if (!primaryId) {
    return {
      agentId: params.agent.id,
      agentName: params.agent.name,
      status: "unbound",
      primaryProviderId: "",
      primaryProviderName: tr("未绑定引擎", "No Runtime Bound"),
      silentDowngradeBlocked: false,
      canInstallLocally: true,
      matchingRemoteDevices: [],
      localAlternatives,
      message: tr(
        "伙伴「{name}」尚未绑定主执行引擎。",
        "Partner \"{name}\" does not have a primary Runtime bound yet.",
        { name: params.agent.name },
      ),
    };
  }

  const localPrimary = params.localProviders.find((p) => p.id === primaryId);
  const lower = primaryId.toLowerCase();
  const inferredPreset = localPrimary?.preset
    ?? (["claude", "codex", "grok", "agy", "dsh", "copilot", "opencode", "qwen", "kimi", "aider"] as const)
      .find((p) => lower === p || lower.includes(p));
  const primaryName = localPrimary?.name?.trim()
    || (inferredPreset === "claude"
      ? "Claude Code"
      : inferredPreset === "codex"
        ? "Codex CLI"
        : inferredPreset === "grok"
          ? "Grok Build"
          : inferredPreset?.toUpperCase() || primaryId);

  if (localPrimary?.available) {
    return {
      agentId: params.agent.id,
      agentName: params.agent.name,
      status: "ready",
      primaryProviderId: primaryId,
      primaryProviderName: primaryName,
      ...(inferredPreset ? { primaryPreset: inferredPreset } : {}),
      silentDowngradeBlocked: false,
      canInstallLocally: false,
      matchingRemoteDevices: [],
      localAlternatives,
      message: tr("本机已就绪「{name}」。", "\"{name}\" is ready on this device.", { name: primaryName }),
    };
  }

  const matchingRemoteDevices: PartnerEngineConsistencyView["matchingRemoteDevices"] = [];
  for (const dev of pickOnlinePeerWorkstations(params.remoteDevices)) {
    const engines = dev.capabilities?.engines ?? [];
    const hit = engines.find(
      (e) => e.available && (e.id === primaryId || (inferredPreset && e.preset === inferredPreset)),
    );
    if (hit) {
      matchingRemoteDevices.push({
        deviceId: dev.deviceId,
        deviceName: deviceDisplayName(dev),
        platform: dev.platform,
        engineId: hit.id,
        engineName: hit.name || primaryName,
        ...(hit.preset ? { enginePreset: hit.preset } : {}),
      });
    }
  }

  if (matchingRemoteDevices.length > 0) {
    return {
      agentId: params.agent.id,
      agentName: params.agent.name,
      status: "missing_remote_available",
      primaryProviderId: primaryId,
      primaryProviderName: primaryName,
      ...(inferredPreset ? { primaryPreset: inferredPreset } : {}),
      silentDowngradeBlocked: true,
      canInstallLocally: Boolean(inferredPreset),
      matchingRemoteDevices,
      localAlternatives,
      message: tr(
        "本机未安装「{engine}」，可一键切到在线工位「{device}」原装执行。",
        "\"{engine}\" is not installed on this device. Switch to online workstation \"{device}\" in one click to run natively.",
        { engine: primaryName, device: matchingRemoteDevices[0]!.deviceName },
      ),
    };
  }

  return {
    agentId: params.agent.id,
    agentName: params.agent.name,
    status: "missing_local_only",
    primaryProviderId: primaryId,
    primaryProviderName: primaryName,
    ...(inferredPreset ? { primaryPreset: inferredPreset } : {}),
    silentDowngradeBlocked: true,
    canInstallLocally: Boolean(inferredPreset),
    matchingRemoteDevices: [],
    localAlternatives,
    message: tr(
      "本机未安装「{engine}」，已阻止静默降级；请在本机补装或手动确认单次改用其他引擎。",
      "\"{engine}\" is not installed on this device, and silent fallback is blocked. Install it locally or confirm a one-time switch to another Runtime.",
      { engine: primaryName },
    ),
  };
}
