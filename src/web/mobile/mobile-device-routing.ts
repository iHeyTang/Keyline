import { cloudBridge } from "../cloud-bridge.ts";
import type { Channel } from "../../../packages/agent/protocol.ts";
import { isExternalChannel, isSideChatChannel, isTopicChannel } from "../../panels/chat-channel-model.ts";

export type DeviceScopedChannel = Channel & { sourceDeviceId?: string; hasUnmigratedRuns?: boolean };

export function chooseConversationDevice<T extends { deviceId: string; online: boolean; lastSeenAt: number }>(
  devices: readonly T[],
  preferredDeviceId?: string | null,
): T | undefined {
  const online = devices.filter(device => device.online);
  return online.find(device => device.deviceId === preferredDeviceId)
    ?? [...online].sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0];
}

export function isRoutableConversation(channel: DeviceScopedChannel): boolean {
  return !channel.archived && channel.kind === "direct" && !isExternalChannel(channel)
    && !isSideChatChannel(channel)
    && (isTopicChannel(channel) || Boolean(channel.lastReplyAt || channel.hasUnmigratedRuns));
}


export function invokeMobileDeviceWorkspace<T = unknown>(method: string, args: Record<string, unknown>, deviceId?: string) {
  const selected = cloudBridge.getSnapshot().workstation?.deviceId;
  return deviceId && deviceId !== selected
    ? cloudBridge.invokeDeviceWorkspaceRpc<T>(deviceId, method, args)
    : cloudBridge.invokeCloudWorkspaceRpc<T>(method, args);
}
