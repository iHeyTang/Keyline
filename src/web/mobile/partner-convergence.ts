import type { AgentProfile, Channel, MatterSummary } from "../../../packages/agent/protocol.ts";

export interface DeviceBundleEntryLike {
  deviceId: string;
  deviceName: string;
  offline: boolean;
  agents: readonly AgentProfile[];
  secretaryAgentId?: string;
  channels: readonly Channel[];
  matters: readonly MatterSummary[];
  activeRunCountsByAgent?: Record<string, number>;
}

export interface DevicePrimaryPartnerEntry {
  deviceId: string;
  deviceName: string;
  offline: boolean;
  agent: AgentProfile;
  canonicalKey: string;
  isUnboundDefault: boolean;
  matterCount: number;
}

export interface PartnerDivergenceState {
  primaryDeviceId: string;
  candidates: DevicePrimaryPartnerEntry[];
  /** Distinct names of other devices' primary partners that differ from the chosen primary. */
  otherPartnerNames: string[];
  /** True when at least two distinct candidate devices are online so convergence RPC can run now. */
  canConvergeNow: boolean;
}

export interface SilentAdoptPlan {
  sourceDeviceId: string;
  targetDeviceIds: string[];
}

export interface ReconciledAllDevicesPartners {
  primaryDeviceId?: string;
  primaryAgent?: AgentProfile;
  /** Deduplicated agent list with all devices' primary partners folded into the single canonical primary partner. */
  mergedAgents: AgentProfile[];
  /** Map from other devices' primary agent IDs -> canonical primary agent ID for unified counts/routing. */
  primaryAgentAliases: Map<string, string>;
  /** Aggregated active run counts keyed by merged agent ID. */
  mergedActiveRunCountsByAgent: Record<string, number>;
  /** Per-device primary partner entries (sorted: preferred/primary first). */
  devicePrimaryPartners: DevicePrimaryPartnerEntry[];
  /** Non-null when devices still have diverged primary partners (different canonicalId or different name). */
  divergence: PartnerDivergenceState | null;
  /** Non-null when one side is an unbound default shell and both sides are online for zero-prompt silent adoption. */
  silentAdoptPlan: SilentAdoptPlan | null;
}

export function resolveDevicePrimaryAgent(
  agents: readonly AgentProfile[],
  secretaryAgentId?: string,
): AgentProfile | undefined {
  const active = agents.filter((a) => !a.archived);
  if (active.length === 0) return undefined;
  if (secretaryAgentId) {
    const matched = active.find((a) => a.id === secretaryAgentId);
    if (matched) return matched;
  }
  return active[0];
}

function partnerCanonicalKey(agent: AgentProfile): string {
  const cleanCanonical = typeof agent.canonicalId === "string" ? agent.canonicalId.trim() : "";
  if (cleanCanonical) return `canon:${cleanCanonical}`;
  return `name:${agent.name.trim().toLowerCase()}`;
}

function arePrimaryPartnersAligned(a: AgentProfile, b: AgentProfile): boolean {
  const canonA = typeof a.canonicalId === "string" ? a.canonicalId.trim() : "";
  const canonB = typeof b.canonicalId === "string" ? b.canonicalId.trim() : "";
  if (canonA && canonB) {
    return canonA === canonB;
  }
  return false;
}

export function reconcileAllDevicesPartners(params: {
  entries: readonly DeviceBundleEntryLike[];
  preferredDeviceId?: string;
}): ReconciledAllDevicesPartners {
  const { entries, preferredDeviceId } = params;
  const devicePrimaryPartners: DevicePrimaryPartnerEntry[] = [];
  const primaryAgentIdByDevice = new Map<string, string>();

  for (const entry of entries) {
    const primary = resolveDevicePrimaryAgent(entry.agents, entry.secretaryAgentId);
    if (!primary) continue;
    primaryAgentIdByDevice.set(entry.deviceId, primary.id);
    const matterCount = entry.matters.filter(
      (m) => (m.ownerAgentId || m.task.assigneeAgentId) === primary.id,
    ).length;
    devicePrimaryPartners.push({
      deviceId: entry.deviceId,
      deviceName: entry.deviceName,
      offline: entry.offline,
      agent: primary,
      canonicalKey: partnerCanonicalKey(primary),
      isUnboundDefault: Boolean(primary.isUnboundDefault) && matterCount === 0,
      matterCount,
    });
  }

  if (devicePrimaryPartners.length === 0) {
    return {
      mergedAgents: [],
      primaryAgentAliases: new Map(),
      mergedActiveRunCountsByAgent: {},
      devicePrimaryPartners: [],
      divergence: null,
      silentAdoptPlan: null,
    };
  }

  // Pick the authoritative primary partner to display across All Devices:
  // 1) preferred/default workstation if it is not an unbound default (or if all are unbound defaults),
  // 2) customized online workstation with highest revision / matterCount,
  // 3) first available workstation.
  const hasCustomized = devicePrimaryPartners.some((p) => !p.isUnboundDefault);
  const scored = [...devicePrimaryPartners].sort((a, b) => {
    const aPreferred = preferredDeviceId && a.deviceId === preferredDeviceId ? 1 : 0;
    const bPreferred = preferredDeviceId && b.deviceId === preferredDeviceId ? 1 : 0;
    if (hasCustomized && a.isUnboundDefault !== b.isUnboundDefault) {
      return a.isUnboundDefault ? 1 : -1;
    }
    if (aPreferred !== bPreferred) return bPreferred - aPreferred;
    if (a.offline !== b.offline) return a.offline ? 1 : -1;
    const revDiff = (b.agent.identityRevision ?? 1) - (a.agent.identityRevision ?? 1);
    if (revDiff !== 0) return revDiff;
    if (b.matterCount !== a.matterCount) return b.matterCount - a.matterCount;
    return (b.agent.updatedAt ?? 0) - (a.agent.updatedAt ?? 0);
  });

  const primaryEntry = scored[0]!;
  const primaryAgent = primaryEntry.agent;
  const primaryAgentAliases = new Map<string, string>();
  const primaryAgentIdSet = new Set<string>();
  for (const item of devicePrimaryPartners) {
    primaryAgentIdSet.add(item.agent.id);
    if (item.agent.id !== primaryAgent.id) {
      primaryAgentAliases.set(item.agent.id, primaryAgent.id);
    }
  }

  // Build mergedAgents: include the single canonical primary agent, plus any genuine non-primary
  // collaborators on individual devices (never treat another device's primary partner as a collaborator).
  const mergedAgents: AgentProfile[] = [primaryAgent];
  const seenAgentIds = new Set<string>([primaryAgent.id]);
  const mergedActiveRunCountsByAgent: Record<string, number> = {};

  for (const entry of entries) {
    const entryPrimaryId = primaryAgentIdByDevice.get(entry.deviceId);
    for (const ag of entry.agents) {
      if (ag.archived) continue;
      if (ag.id === entryPrimaryId || primaryAgentIdSet.has(ag.id)) continue;
      if (!seenAgentIds.has(ag.id)) {
        seenAgentIds.add(ag.id);
        mergedAgents.push(ag);
      }
    }
    if (!entry.offline && entry.activeRunCountsByAgent) {
      for (const [agId, count] of Object.entries(entry.activeRunCountsByAgent)) {
        const mappedId = primaryAgentAliases.get(agId) ?? agId;
        mergedActiveRunCountsByAgent[mappedId] = (mergedActiveRunCountsByAgent[mappedId] ?? 0) + count;
      }
    }
  }

  // Detect divergence across devices' primary partners.
  const divergedOthers = scored
    .slice(1)
    .filter((item) => !arePrimaryPartnersAligned(primaryAgent, item.agent));

  let silentAdoptPlan: SilentAdoptPlan | null = null;
  let divergence: PartnerDivergenceState | null = null;

  if (divergedOthers.length > 0) {
    const onlineUnboundTargets = !primaryEntry.offline && !primaryEntry.isUnboundDefault
      ? divergedOthers.filter((item) => !item.offline && item.isUnboundDefault)
      : [];
    if (onlineUnboundTargets.length > 0) {
      silentAdoptPlan = {
        sourceDeviceId: primaryEntry.deviceId,
        targetDeviceIds: onlineUnboundTargets.map((item) => item.deviceId),
      };
    }

    const remainingManualDiverged = divergedOthers.filter(
      (item) => !onlineUnboundTargets.some((t) => t.deviceId === item.deviceId),
    );
    if (remainingManualDiverged.length > 0) {
      const otherNames = [...new Set(
        remainingManualDiverged
          .map((item) => item.agent.name.trim())
          .filter((name) => name && name !== primaryAgent.name.trim()),
      )];
      const onlineCandidates = scored.filter((item) => !item.offline);
      const hasOnlineDivergence = onlineCandidates.length >= 2
        && onlineCandidates.some((item) => !arePrimaryPartnersAligned(onlineCandidates[0]!.agent, item.agent));
      divergence = {
        primaryDeviceId: primaryEntry.deviceId,
        candidates: scored,
        otherPartnerNames: otherNames,
        canConvergeNow: hasOnlineDivergence,
      };
    }
  }

  return {
    primaryDeviceId: primaryEntry.deviceId,
    primaryAgent,
    mergedAgents,
    primaryAgentAliases,
    mergedActiveRunCountsByAgent,
    devicePrimaryPartners: scored,
    divergence,
    silentAdoptPlan,
  };
}
