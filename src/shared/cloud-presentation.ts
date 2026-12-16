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
  requireEmailCodeOnRegister: boolean;
}

export interface CloudUserView {
  id: string;
  email: string;
  displayName: string;
  plan: string;
  region: string;
  hasPassword: boolean;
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
  platform: string;
  arch: string;
  appVersion: string;
  capabilities?: {
    engines?: CloudDeviceEngineCap[];
    projects?: Array<{ id: string; name: string; hasLocalCwd: boolean }>;
    supportsWorkstation?: boolean;
    appVersion?: string;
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
  latestSyncSeq: number;
  devices: CloudDeviceView[];
  remotePendingApprovals: CloudRemoteApprovalView[];
  activeRemoteRuns: CloudRemoteWorkstationRunView[];
  oauthProviders: Array<{ provider: "github" | "google"; configured: boolean }>;
  registrationPolicy?: CloudRegistrationPolicyView;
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
      return "实时在线";
    case "connecting":
      return "正在连接…";
    case "reconnecting":
      return "正在重连…";
    default:
      return "未连接";
  }
}

export function formatCloudRegionLabel(region?: string | null): string {
  const clean = (region ?? "").trim().toLowerCase();
  if (!clean) return "默认区域";
  const map: Record<string, string> = {
    "cn-hangzhou": "国内 · 杭州",
    "cn-shanghai": "国内 · 上海",
    "cn-beijing": "国内 · 北京",
    "cn-shenzhen": "国内 · 深圳",
    "cn-hongkong": "香港节点",
    "global-us": "海外 · 美国",
    "us-west": "海外 · 美西",
    "eu-central": "海外 · 欧洲",
    "ap-singapore": "海外 · 新加坡",
  };
  return map[clean] ?? region!.trim();
}

export function pickOnlinePeerWorkstations(devices: readonly CloudDeviceView[]): CloudDeviceView[] {
  return devices.filter((d) => d.online && !d.isCurrentDevice);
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
      primaryProviderName: "未绑定引擎",
      silentDowngradeBlocked: false,
      canInstallLocally: true,
      matchingRemoteDevices: [],
      localAlternatives,
      message: `伙伴「${params.agent.name}」尚未绑定主执行引擎。`,
    };
  }

  const localPrimary = params.localProviders.find((p) => p.id === primaryId);
  const lower = primaryId.toLowerCase();
  const inferredPreset = localPrimary?.preset
    ?? (["claude", "codex", "gemini", "cursor", "agy", "dsh", "copilot", "opencode", "qwen", "kimi", "aider"] as const)
      .find((p) => lower === p || lower.includes(p));
  const primaryName = localPrimary?.name?.trim()
    || (inferredPreset === "claude"
      ? "Claude Code"
      : inferredPreset === "codex"
        ? "Codex CLI"
        : inferredPreset === "gemini"
          ? "Gemini CLI"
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
      message: `本机已就绪「${primaryName}」。`,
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
        deviceName: dev.name,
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
      message: `本机未安装「${primaryName}」，可一键切到在线工位「${matchingRemoteDevices[0]!.deviceName}」原装执行。`,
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
    message: `本机未安装「${primaryName}」，已阻止静默降级；请在本机补装或手动确认单次改用其他引擎。`,
  };
}
