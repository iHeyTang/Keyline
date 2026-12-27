import type {
  AgentProfile,
  ApprovalRequest,
  Channel,
  MatterSummary,
  Organization,
  TaskProject,
} from "../../packages/agent/protocol.ts";
import type { CompactProviderLike } from "./partner-squad.ts";

export interface DeviceSourceMeta {
  sourceDeviceId?: string;
  sourceDeviceName?: string;
  sourceDeviceOffline?: boolean;
  sourceCachedAt?: number;
}

export type DeviceScopedMatter = MatterSummary & DeviceSourceMeta;
export type DeviceScopedApproval = ApprovalRequest & DeviceSourceMeta & {
  requestDeviceId?: string;
  requestDeviceName?: string;
};
export type DeviceScopedProject = TaskProject & DeviceSourceMeta;
export type DeviceScopedChannel = Channel & DeviceSourceMeta;
export type DeviceScopedAgent = AgentProfile & DeviceSourceMeta;

export interface CachedDeviceBundle {
  deviceId: string;
  deviceName: string;
  cachedAt: number;
  activeOrgId?: string | null;
  organizations?: Organization[];
  projects?: TaskProject[];
  agents?: AgentProfile[];
  secretaryAgentId?: string;
  channels?: Channel[];
  matters?: MatterSummary[];
  activeRunCounts?: { total: number; byAgent: Record<string, number> };
  providers?: CompactProviderLike[];
}

const CACHE_KEY_PREFIX = "keyline:device-bundle-cache:v1:";
const MAX_CACHED_MATTERS = 60;
const MAX_CACHED_CHANNELS = 40;
const MAX_CACHED_DEVICES = 12;

function cacheStorageKey(userId: string): string {
  return `${CACHE_KEY_PREFIX}${userId.trim()}`;
}

function getLocalStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // private browsing / unavailable storage
  }
  return null;
}

function readAllForUser(userId: string): Record<string, CachedDeviceBundle> {
  const cleanUser = userId.trim();
  if (!cleanUser) return {};
  const storage = getLocalStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(cacheStorageKey(cleanUser));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, CachedDeviceBundle>;
  } catch {
    return {};
  }
}

function writeAllForUser(userId: string, map: Record<string, CachedDeviceBundle>): void {
  const cleanUser = userId.trim();
  if (!cleanUser) return;
  const storage = getLocalStorage();
  if (!storage) return;
  const key = cacheStorageKey(cleanUser);
  const entries = Object.entries(map)
    .sort(([, a], [, b]) => (b.cachedAt || 0) - (a.cachedAt || 0))
    .slice(0, MAX_CACHED_DEVICES);
  const next = Object.fromEntries(entries);
  try {
    storage.setItem(key, JSON.stringify(next));
    return;
  } catch {
    // Quota exceeded: trim matters further and retry once
  }
  try {
    const trimmed = Object.fromEntries(
      entries.slice(0, 6).map(([id, item]) => [
        id,
        {
          ...item,
          matters: item.matters?.slice(0, 20),
          channels: item.channels?.slice(0, 15),
        },
      ]),
    );
    storage.setItem(key, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota failures so live flows are never disrupted
  }
}

function trimMatterForCache(matter: MatterSummary): MatterSummary {
  const text = typeof matter.task?.text === "string" && matter.task.text.length > 600
    ? `${matter.task.text.slice(0, 600)}…`
    : matter.task?.text;
  const bossSummary = typeof matter.bossSummary === "string" && matter.bossSummary.length > 600
    ? `${matter.bossSummary.slice(0, 600)}…`
    : matter.bossSummary;
  return {
    ...matter,
    ...(bossSummary !== undefined ? { bossSummary } : {}),
    task: {
      ...matter.task,
      ...(text !== undefined ? { text } : {}),
    },
  };
}

export function readDeviceBundleCache(userId: string, deviceId: string): CachedDeviceBundle | null {
  const cleanDevice = deviceId.trim();
  if (!cleanDevice) return null;
  const map = readAllForUser(userId);
  const entry = map[cleanDevice];
  if (!entry || entry.deviceId !== cleanDevice) return null;
  return entry;
}

export function listCachedDeviceBundles(userId: string): Record<string, CachedDeviceBundle> {
  return readAllForUser(userId);
}

export function writeDeviceBundleCache(
  userId: string,
  deviceId: string,
  deviceName: string,
  bundle: {
    activeOrgId?: string | null;
    organizations?: Organization[];
    projects?: TaskProject[];
    agents?: AgentProfile[];
    secretaryAgentId?: string;
    channels?: Channel[];
    matters?: MatterSummary[];
    activeRunCounts?: { total: number; byAgent: Record<string, number> };
    providers?: CompactProviderLike[];
  },
  cachedAt = Date.now(),
): CachedDeviceBundle | null {
  const cleanUser = userId.trim();
  const cleanDevice = deviceId.trim();
  if (!cleanUser || !cleanDevice) return null;

  const sortedMatters = Array.isArray(bundle.matters)
    ? [...bundle.matters]
        .sort((a, b) => (b.lastDeliveredAt ?? b.task.updatedAt ?? b.task.createdAt ?? 0)
          - (a.lastDeliveredAt ?? a.task.updatedAt ?? a.task.createdAt ?? 0))
        .slice(0, MAX_CACHED_MATTERS)
        .map(trimMatterForCache)
    : undefined;

  const trimmedChannels = Array.isArray(bundle.channels)
    ? bundle.channels.slice(0, MAX_CACHED_CHANNELS)
    : undefined;

  const entry: CachedDeviceBundle = {
    deviceId: cleanDevice,
    deviceName: deviceName.trim() || cleanDevice,
    cachedAt,
    ...(bundle.activeOrgId !== undefined ? { activeOrgId: bundle.activeOrgId } : {}),
    ...(Array.isArray(bundle.organizations) ? { organizations: bundle.organizations } : {}),
    ...(Array.isArray(bundle.projects) ? { projects: bundle.projects } : {}),
    ...(Array.isArray(bundle.agents) ? { agents: bundle.agents } : {}),
    ...(bundle.secretaryAgentId ? { secretaryAgentId: bundle.secretaryAgentId } : {}),
    ...(trimmedChannels ? { channels: trimmedChannels } : {}),
    ...(sortedMatters ? { matters: sortedMatters } : {}),
    ...(bundle.activeRunCounts ? { activeRunCounts: bundle.activeRunCounts } : {}),
    ...(Array.isArray(bundle.providers) ? { providers: bundle.providers } : {}),
  };

  const map = readAllForUser(cleanUser);
  map[cleanDevice] = entry;
  writeAllForUser(cleanUser, map);
  return entry;
}

export function removeDeviceBundleCache(userId: string, deviceId: string): void {
  const cleanDevice = deviceId.trim();
  if (!cleanDevice) return;
  const map = readAllForUser(userId);
  if (!(cleanDevice in map)) return;
  delete map[cleanDevice];
  writeAllForUser(userId, map);
}

export function clearDeviceBundleCache(userId: string): void {
  const cleanUser = userId.trim();
  if (!cleanUser) return;
  const storage = getLocalStorage();
  if (!storage) return;
  try {
    storage.removeItem(cacheStorageKey(cleanUser));
  } catch {
    // ignore
  }
}

export function tagMatterWithDevice(
  matter: MatterSummary,
  meta: { deviceId: string; deviceName: string; offline?: boolean; cachedAt?: number },
): DeviceScopedMatter {
  return {
    ...matter,
    sourceDeviceId: meta.deviceId,
    sourceDeviceName: meta.deviceName,
    ...(meta.offline ? { sourceDeviceOffline: true } : {}),
    ...(meta.cachedAt ? { sourceCachedAt: meta.cachedAt } : {}),
  };
}
