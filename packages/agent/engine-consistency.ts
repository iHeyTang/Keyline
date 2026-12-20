import type { AgentProfile, RuntimePreset, RuntimeProviderRecord } from "./protocol.ts";
import type { KeylineCloudDevice } from "./keyline-cloud.ts";

export type PartnerEngineConsistencyStatus =
  | "ready"
  | "unbound"
  | "missing_remote_available"
  | "missing_local_only";

export interface RemoteWorkstationEngineMatch {
  deviceId: string;
  deviceName: string;
  platform: string;
  engineId: string;
  engineName: string;
  enginePreset?: string;
}

export interface LocalAlternativeEngineOption {
  id: string;
  name: string;
  preset?: RuntimePreset;
}

export interface PartnerEngineConsistencyReport {
  agentId: string;
  agentName: string;
  status: PartnerEngineConsistencyStatus;
  primaryProviderId: string;
  primaryProviderName: string;
  primaryPreset?: RuntimePreset;
  /** True when local device is missing the partner's primary engine and Keyline refuses silent downgrade. */
  silentDowngradeBlocked: boolean;
  canInstallLocally: boolean;
  matchingRemoteDevices: RemoteWorkstationEngineMatch[];
  localAlternatives: LocalAlternativeEngineOption[];
  message: string;
}

function inferPresetFromProviderId(providerId: string): RuntimePreset | undefined {
  const lower = providerId.trim().toLowerCase();
  const known: RuntimePreset[] = [
    "keyline", "codex", "claude", "agy", "dsh", "cursor", "copilot", "opencode",
    "hermes", "openclaw", "kiro", "goose", "cline", "auggie", "droid", "amp",
    "pi", "crush", "aider", "qwen", "kimi", "codebuddy", "doubao", "trae", "qoder", "iflow",
  ];
  for (const preset of known) {
    if (lower === preset || lower === `runtime:${preset}` || lower.startsWith(`${preset}:`) || lower.includes(`:${preset}`)) {
      return preset;
    }
  }
  return undefined;
}

function friendlyEngineLabel(providerId: string, provider?: RuntimeProviderRecord, preset?: RuntimePreset): string {
  if (provider?.name?.trim()) return provider.name.trim();
  const p = preset ?? inferPresetFromProviderId(providerId);
  if (p === "keyline") return "Keyline AI";
  if (p === "claude") return "Claude Code";
  if (p === "codex") return "Codex CLI";
  if (p === "gemini") return "Gemini CLI";
  if (p === "cursor") return "Cursor Agent";
  if (p === "agy") return "Antigravity CLI";
  return p ? p.toUpperCase() : (providerId || "未指定引擎");
}

/**
 * Evaluates the "Declare Globally, Resolve Locally" & "Never Silently Downgrade Engine" guardrail.
 * Local availability probes NEVER overwrite `agent.runtimeProviderId`; instead this report guides
 * the UI to present the 3 explicit choices:
 *   1. Route execution to an online peer workstation that has the original engine;
 *   2. Install/login the matching engine locally;
 *   3. Explicitly use a local alternative for this single turn only.
 */
export function evaluatePartnerEngineConsistency(params: {
  agent: Pick<AgentProfile, "id" | "name" | "runtimeProviderId">;
  localProviders: readonly RuntimeProviderRecord[];
  remoteDevices: readonly KeylineCloudDevice[];
}): PartnerEngineConsistencyReport {
  const primaryId = (params.agent.runtimeProviderId ?? "").trim();
  const localAlternatives: LocalAlternativeEngineOption[] = params.localProviders
    .filter((p) => p.available)
    .map((p) => ({
      id: p.id,
      name: p.name,
      ...(p.preset ? { preset: p.preset } : {}),
    }));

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
      message: `伙伴「${params.agent.name}」尚未绑定主执行引擎，请先为其选择或安装执行引擎。`,
    };
  }

  const localPrimary = params.localProviders.find((p) => p.id === primaryId);
  const preset = localPrimary?.preset ?? inferPresetFromProviderId(primaryId);
  const primaryName = friendlyEngineLabel(primaryId, localPrimary, preset);

  if (localPrimary?.available) {
    return {
      agentId: params.agent.id,
      agentName: params.agent.name,
      status: "ready",
      primaryProviderId: primaryId,
      primaryProviderName: primaryName,
      ...(preset ? { primaryPreset: preset } : {}),
      silentDowngradeBlocked: false,
      canInstallLocally: false,
      matchingRemoteDevices: [],
      localAlternatives,
      message: `本机已就绪原装引擎「${primaryName}」。`,
    };
  }

  const matchingRemoteDevices: RemoteWorkstationEngineMatch[] = [];
  for (const dev of params.remoteDevices) {
    if (!dev.online || dev.isCurrentDevice) continue;
    const engines = Array.isArray(dev.capabilities?.engines) ? dev.capabilities.engines : [];
    const matched = engines.find(
      (eng) =>
        eng.available
        && (eng.id === primaryId || (preset && eng.preset === preset)),
    );
    if (matched) {
      matchingRemoteDevices.push({
        deviceId: dev.deviceId,
        deviceName: dev.remark?.trim() || dev.name,
        platform: dev.platform,
        engineId: matched.id,
        engineName: matched.name || primaryName,
        ...(matched.preset ? { enginePreset: matched.preset } : {}),
      });
    }
  }

  if (matchingRemoteDevices.length > 0) {
    const first = matchingRemoteDevices[0]!;
    return {
      agentId: params.agent.id,
      agentName: params.agent.name,
      status: "missing_remote_available",
      primaryProviderId: primaryId,
      primaryProviderName: primaryName,
      ...(preset ? { primaryPreset: preset } : {}),
      silentDowngradeBlocked: true,
      canInstallLocally: Boolean(preset && preset !== "keyline"),
      matchingRemoteDevices,
      localAlternatives,
      message: preset === "keyline" ? `请登录 Keyline 并检查云端服务，也可在在线工位「${first.deviceName}」执行。` : `本机未安装「${primaryName}」，为保证伙伴水准不静默降级；可一键切到在线工位「${first.deviceName}」原装执行，或在本机补装/单次改用本机引擎。`,
    };
  }

  return {
    agentId: params.agent.id,
    agentName: params.agent.name,
    status: "missing_local_only",
    primaryProviderId: primaryId,
    primaryProviderName: primaryName,
    ...(preset ? { primaryPreset: preset } : {}),
    silentDowngradeBlocked: true,
    canInstallLocally: Boolean(preset && preset !== "keyline"),
    matchingRemoteDevices: [],
    localAlternatives,
    message: preset === "keyline" ? "Keyline AI 暂不可用，请登录 Keyline 并检查云端服务。" : `本机未检测到「${primaryName}」（且暂无拥有该引擎的在线工位），已阻止静默降级；请先在本机安装/登录，或手动确认仅本次改用其他本机引擎。`,
  };
}
