import { isTauri } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import type { ApprovalRequest, MatterSummary, TaskProject } from "../../packages/agent/protocol.ts";
import {
  deviceDisplayName,
  isRemoteAccessBlocked,
  otherComputers,
  type CloudDeviceView,
  type CloudStatusSnapshotView,
} from "../shared/cloud-presentation.ts";
import {
  readDeviceBundleCache,
  tagMatterWithDevice,
  writeDeviceBundleCache,
  type CachedDeviceBundle,
  type DeviceScopedMatter,
} from "../shared/device-bundle-cache.ts";
import { workspaceRpc } from "./workspace-window-helpers";

interface PeerBundleResponse {
  activeOrgId?: string | null;
  projects?: TaskProject[];
  matters?: MatterSummary[];
  approvals?: ApprovalRequest[];
  workspaceOffline?: boolean;
}

export interface DesktopPeerBundlesState {
  matters: DeviceScopedMatter[];
  projects: TaskProject[];
  approvals: Array<ApprovalRequest & { requestDeviceId?: string; requestDeviceName?: string }>;
  peerDevices: CloudDeviceView[];
}

export function useDesktopPeerBundles(
  cloudStatus: CloudStatusSnapshotView | null,
  enabled: boolean,
): DesktopPeerBundlesState {
  const [peerData, setPeerData] = useState<Omit<DesktopPeerBundlesState, "peerDevices">>({
    matters: [],
    projects: [],
    approvals: [],
  });

  const userId = cloudStatus?.signedIn ? cloudStatus.user?.id ?? "" : "";
  const serverUrl = cloudStatus?.signedIn ? cloudStatus.serverUrl ?? "" : "";
  const blocked = isRemoteAccessBlocked(cloudStatus);

  const peerDevices = useMemo(
    () => (cloudStatus?.signedIn && !blocked ? otherComputers(cloudStatus) : []),
    [cloudStatus, blocked],
  );
  const peerSignature = useMemo(
    () => peerDevices.map(d => `${d.deviceId}:${d.online ? 1 : 0}:${deviceDisplayName(d)}`).join("|"),
    [peerDevices],
  );

  useEffect(() => {
    if (!isTauri() || !enabled || !userId || !serverUrl || blocked || peerDevices.length === 0) {
      setPeerData({ matters: [], projects: [], approvals: [] });
      return;
    }

    let disposed = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    const loadAllPeers = async () => {
      const results = await Promise.all(peerDevices.map(async (peer) => {
        const name = deviceDisplayName(peer);
        if (peer.online) {
          try {
            const bundle = await workspaceRpc<PeerBundleResponse>("cloud_remote_workspace", {
              serverUrl,
              userId,
              targetDeviceId: peer.deviceId,
              method: "channel_workspace_bundle",
              args: { includeSnapshot: false, conversationPage: true, mobile: true },
            });
            if (bundle && typeof bundle === "object" && bundle.workspaceOffline !== true) {
              writeDeviceBundleCache(userId, peer.deviceId, name, bundle as CachedDeviceBundle);
              return { peer, name, bundle, offline: false, cachedAt: undefined as number | undefined };
            }
          } catch {
            // Fall back to local read-only cache below.
          }
        }
        const cached = readDeviceBundleCache(userId, peer.deviceId);
        return {
          peer,
          name,
          bundle: cached ? (cached as unknown as PeerBundleResponse) : null,
          offline: true,
          cachedAt: cached?.cachedAt,
        };
      }));
      if (disposed) return;

      const matters: DeviceScopedMatter[] = [];
      const projects: TaskProject[] = [];
      const approvals: Array<ApprovalRequest & { requestDeviceId?: string; requestDeviceName?: string }> = [];
      const seenProjectIds = new Set<string>();
      const seenApprovalIds = new Set<string>();

      for (const entry of results) {
        if (!entry.bundle) continue;
        const tag = {
          deviceId: entry.peer.deviceId,
          deviceName: entry.name,
          offline: entry.offline,
          cachedAt: entry.cachedAt,
        };
        for (const m of entry.bundle.matters ?? []) {
          matters.push(tagMatterWithDevice(m, tag));
        }
        for (const p of entry.bundle.projects ?? []) {
          if (!seenProjectIds.has(p.id)) {
            seenProjectIds.add(p.id);
            projects.push(p);
          }
        }
        if (!entry.offline) {
          for (const a of entry.bundle.approvals ?? []) {
            if (!a.id || seenApprovalIds.has(a.id)) continue;
            seenApprovalIds.add(a.id);
            approvals.push({ ...a, requestDeviceId: entry.peer.deviceId, requestDeviceName: entry.name });
          }
        }
      }

      setPeerData({ matters, projects, approvals });
    };

    void loadAllPeers();
    timer = setInterval(() => {
      if (typeof document === "undefined" || !document.hidden) {
        void loadAllPeers();
      }
    }, 30_000);

    return () => {
      disposed = true;
      if (timer !== undefined) clearInterval(timer);
    };
  }, [enabled, userId, serverUrl, blocked, peerSignature]);

  return { ...peerData, peerDevices };
}
