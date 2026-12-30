import type { AgentProfile, RuntimeProviderRecord, TaskProject } from "../../packages/agent/protocol.ts";
import {
  deviceDisplayName,
  isRemoteAccessBlocked,
  otherComputers,
  type CloudDeviceView,
  type CloudStatusSnapshotView,
} from "../shared/cloud-presentation.ts";
import type { DeviceScopedApproval, DeviceScopedMatter } from "../shared/device-bundle-cache.ts";
import { tr } from "../shared/i18n.ts";
import { DIRECT_WORKSPACE_COMMAND_MAP } from "../shared/remote-commands.ts";

export interface RemoteMatterTarget {
  deviceId: string;
  deviceName: string;
  online: boolean;
  serverUrl: string;
  userId: string;
  cachedAt?: number;
  device?: CloudDeviceView;
}

export type DesktopWorkspaceRpc = <T>(
  method: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export function isRemotePeerDeviceId(
  sourceDeviceId?: string | null,
  localDeviceId?: string | null,
): boolean {
  const cleanSource = sourceDeviceId?.trim() ?? "";
  if (!cleanSource || cleanSource === "local") return false;
  const cleanLocal = localDeviceId?.trim() ?? "";
  if (cleanLocal && cleanSource === cleanLocal) return false;
  return true;
}

export function resolveRemoteMatterTarget(params: {
  taskId?: string | null;
  approvalId?: string | null;
  deviceId?: string | null;
  matters: readonly DeviceScopedMatter[];
  approvals?: readonly DeviceScopedApproval[];
  cloudStatus: CloudStatusSnapshotView | null;
  enabled: boolean;
}): RemoteMatterTarget | null {
  const { taskId, approvalId, deviceId, matters, approvals, cloudStatus, enabled } = params;
  if (!enabled || !cloudStatus?.signedIn || isRemoteAccessBlocked(cloudStatus)) return null;
  const userId = cloudStatus.user?.id?.trim() ?? "";
  const serverUrl = cloudStatus.serverUrl?.trim() ?? "";
  if (!userId || !serverUrl) return null;

  let resolvedDeviceId = deviceId?.trim() ?? "";
  let fallbackDeviceName = "";
  let fallbackOffline: boolean | undefined;
  let cachedAt: number | undefined;

  if (!resolvedDeviceId && taskId?.trim()) {
    const cleanTaskId = taskId.trim();
    const matter = matters.find((m) => m.task.id === cleanTaskId);
    if (matter?.sourceDeviceId) {
      resolvedDeviceId = matter.sourceDeviceId.trim();
      fallbackDeviceName = matter.sourceDeviceName?.trim() ?? "";
      fallbackOffline = matter.sourceDeviceOffline;
      cachedAt = matter.sourceCachedAt;
    }
  }

  if (!resolvedDeviceId && approvalId?.trim() && approvals) {
    const cleanApprovalId = approvalId.trim();
    const approval = approvals.find((a) => a.id === cleanApprovalId);
    const reqDevice = approval?.requestDeviceId?.trim() || approval?.sourceDeviceId?.trim() || "";
    if (reqDevice) {
      resolvedDeviceId = reqDevice;
      fallbackDeviceName = approval?.requestDeviceName?.trim() || approval?.sourceDeviceName?.trim() || "";
      fallbackOffline = approval?.sourceDeviceOffline;
      cachedAt = approval?.sourceCachedAt;
    }
  }

  if (!isRemotePeerDeviceId(resolvedDeviceId, cloudStatus.deviceId)) return null;

  const peer = otherComputers(cloudStatus).find((d) => d.deviceId === resolvedDeviceId);
  const online = peer ? Boolean(peer.online) : fallbackOffline === false;
  const deviceName = (peer ? deviceDisplayName(peer)?.trim() : "") || fallbackDeviceName || resolvedDeviceId;

  return {
    deviceId: resolvedDeviceId,
    deviceName,
    online,
    serverUrl,
    userId,
    ...(cachedAt !== undefined ? { cachedAt } : {}),
    ...(peer ? { device: peer } : {}),
  };
}

export async function invokeDesktopMatterRpc<T>(
  method: string,
  args: Record<string, unknown>,
  target: RemoteMatterTarget | null,
  rpc: DesktopWorkspaceRpc,
): Promise<T> {
  if (!target) {
    return rpc<T>(method, args);
  }
  if (!target.online) {
    throw new Error(
      tr(
        "「{name}」当前离线，暂不支持执行此操作。",
        "“{name}” is offline. This action requires that computer to be online.",
        { name: target.deviceName },
      ),
    );
  }
  return rpc<T>("cloud_remote_workspace", {
    serverUrl: target.serverUrl,
    userId: target.userId,
    targetDeviceId: target.deviceId,
    method,
    args,
  });
}

export function resolveRemoteCommandMethod(command: string): string | null {
  return DIRECT_WORKSPACE_COMMAND_MAP[command] ?? null;
}

export function mergePeerAgents(
  localAgents: readonly AgentProfile[],
  peerAgents?: readonly AgentProfile[],
): AgentProfile[] {
  if (!peerAgents || peerAgents.length === 0) return [...localAgents];
  const merged = new Map<string, AgentProfile>();
  for (const agent of localAgents) merged.set(agent.id, agent);
  for (const agent of peerAgents) merged.set(agent.id, agent);
  return [...merged.values()];
}

export function mergePeerProviders(
  localProviders: readonly RuntimeProviderRecord[],
  peerProviders?: readonly RuntimeProviderRecord[],
): RuntimeProviderRecord[] {
  if (!peerProviders || peerProviders.length === 0) return [...localProviders];
  return [...peerProviders];
}

export function mergePeerProjects(
  localProjects: readonly TaskProject[],
  peerProjects?: readonly TaskProject[],
): TaskProject[] {
  if (!peerProjects || peerProjects.length === 0) return [...localProjects];
  const merged = new Map<string, TaskProject>();
  for (const project of localProjects) merged.set(project.id, project);
  for (const project of peerProjects) merged.set(project.id, project);
  return [...merged.values()];
}
