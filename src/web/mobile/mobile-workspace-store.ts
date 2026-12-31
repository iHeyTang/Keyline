import { detectArtifactPreviewKind } from "../../panels/artifact-preview-model.ts";
import { webRandomUuid } from "../random-uuid.ts";
import { mobileDraftImages, MAX_MOBILE_MEDIA_PREVIEW_BYTES } from "./mobile-attachment-source.ts";
import { downloadArtifactInBrowser } from "../../shared/remote-commands.ts";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  ActiveAsyncCommandSummary,
  AgentProfile,
  ApprovalRequest,
  BackgroundTask,
  Channel,
  LiveRunSummary,
  MatterDisposition,
  MatterDocument,
  MatterDocumentStatus,
  MatterInstructionDeliveryMode,
  MatterLedgerPatchInput,
  MatterSummary,
  MatterWaitingMeta,
  MatterXray,
  Organization,
  PartnerIdentitySummary,
  ReasoningEffortLevel,
  Snapshot,
  StagedActionRecord,
  TaskProject,
  WikiRevisionRecord,
} from "../../../packages/agent/protocol.ts";
import type { CompactProviderLike } from "../../shared/partner-squad.ts";
import {
  learningReceiptIdentity,
  mergeLearningReceipts,
  normalizeLearningReceipt,
  type LearningReceiptLike,
} from "../../shared/matter-review-learning.ts";
import type { AsyncCommandInspectSnapshot } from "../../shared/async-command-presentation.ts";
import type { WakeupWatchCheckNowResponse } from "../../shared/wakeup-watch-presentation.ts";
import { useNotice } from "../../shared/FloatingNotice";
import { withPendingApprovals } from "../../shared/matter-attention.ts";
import { useI18n } from "../../shared/i18n.ts";
import { deviceDisplayName } from "../../shared/cloud-presentation.ts";
import {
  readDeviceBundleCache,
  tagMatterWithDevice,
  type CachedDeviceBundle,
  type DeviceScopedMatter,
} from "../../shared/device-bundle-cache.ts";
import {
  reconcileAllDevicesPartners,
  type PartnerDivergenceState,
} from "./partner-convergence.ts";
import {
  cloudBridge,
  isDesktopWorkstationDevice,
  type CloudDevice,
} from "../cloud-bridge.ts";
import {
  mergePendingApprovals,
} from "./mobile-helpers.ts";
import { ALL_WORKSTATIONS_ID, shortComputerName } from "../../shared/workstation-presentation.ts";
import { mobileDraftKey, type MobileSession } from "./mobile-session.ts";
import { mobileBundleReader } from "./mobile-bundle-reader.ts";
import { invokeMobileDeviceWorkspace, type DeviceScopedChannel } from "./mobile-device-routing.ts";
import { useMobileRefresh } from "./mobile-refresh.ts";
import type { MobileUploadedAttachment } from "./MobilePrimitives.tsx";

export interface MobileDeviceSummary {
  deviceId: string;
  online: boolean;
  cachedAt?: number;
  matterCount: number;
  runningCount: number;
  pendingApprovalCount: number;
  projectCount: number;
  agentCount: number;
  activeOrgName?: string;
  projects: TaskProject[];
  agents: AgentProfile[];
  secretaryAgentId?: string;
  orgId?: string | null;
  channels: DeviceScopedChannel[];
  liveRuns: LiveRunSummary[];
  activeAsyncCommands: ActiveAsyncCommandSummary[];
}

interface WorkspaceBundlePayload {
  organizations?: Organization[];
  activeOrgId?: string | null;
  channels?: Channel[];
  agents?: AgentProfile[];
  secretaryAgentId?: string;
  approvals?: ApprovalRequest[];
  matters?: DeviceScopedMatter[];
  projects?: TaskProject[];
  activeRunCounts?: { total: number; byAgent: Record<string, number> };
  liveRuns?: LiveRunSummary[];
  activeAsyncCommands?: ActiveAsyncCommandSummary[];
  legacyMigratableChannelIds?: string[];
  legacyChatCount?: number;
  providers?: CompactProviderLike[];
  workspaceOffline?: boolean;
}

function invokeForTask<T = unknown>(method: string, args: Record<string, unknown>, deviceId?: string) {
  const taskId = args.taskId ?? args.rootTaskId;
  const owner = typeof taskId === "string" ? cloudBridge.resolveDeviceIdForItem("task", taskId) : undefined;
  return invokeMobileDeviceWorkspace<T>(method, args, deviceId ?? owner);
}

function summarizeDeviceBundle(
  device: CloudDevice,
  bundle: WorkspaceBundlePayload | CachedDeviceBundle | null,
  opts: { online: boolean; cachedAt?: number; pendingApprovalsCount?: number },
): MobileDeviceSummary {
  const matters = Array.isArray(bundle?.matters) ? bundle.matters : [];
  const projects = Array.isArray(bundle?.projects) ? bundle.projects.filter(p => !p.archived) : [];
  const agents = Array.isArray(bundle?.agents) ? bundle.agents.filter(a => !a.archived) : [];
  const orgs = Array.isArray(bundle?.organizations) ? bundle.organizations.filter(o => !o.archived) : [];
  const activeOrg = orgs.find(o => o.id === bundle?.activeOrgId) ?? orgs[0];
  const runningFromBundle = opts.online ? Number(bundle?.activeRunCounts?.total ?? 0) : 0;
  const runningFromMatters = opts.online
    ? matters.filter(m => m.task.status === "running" || m.task.status === "queued").length
    : 0;
  const approvalsFromBundle = opts.online && bundle && "approvals" in bundle && Array.isArray(bundle.approvals)
    ? bundle.approvals.filter(a => a.status === "pending").length
    : 0;
  return {
    deviceId: device.deviceId,
    online: opts.online,
    cachedAt: opts.cachedAt,
    matterCount: matters.length,
    runningCount: Math.max(runningFromBundle, runningFromMatters),
    pendingApprovalCount: Math.max(approvalsFromBundle, opts.pendingApprovalsCount ?? 0),
    projectCount: projects.length,
    agentCount: agents.length || (device.capabilities?.agents?.length ?? 0),
    activeOrgName: activeOrg?.name,
    projects,
    agents,
    secretaryAgentId: bundle?.secretaryAgentId,
    orgId: bundle?.activeOrgId,
    channels: (bundle?.channels ?? []).map(channel => ({ ...channel, sourceDeviceId: device.deviceId })),
    liveRuns: opts.online && bundle && "liveRuns" in bundle ? bundle.liveRuns ?? [] : [],
    activeAsyncCommands: opts.online && bundle && "activeAsyncCommands" in bundle ? bundle.activeAsyncCommands ?? [] : [],
  };
}

export function useMobileWorkspace(session: MobileSession, { silentInitialSync = false } = {}) {
  const { tr } = useI18n();
  const bridge = useSyncExternalStore(cloudBridge.subscribeState, cloudBridge.getSnapshot);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [activeOrgId, setActiveOrgId] = useState<string | null>(null);
  const [projects, setProjects] = useState<TaskProject[]>([]);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [secretaryAgentId, setSecretaryAgentId] = useState<string | undefined>(undefined);
  const [channels, setChannels] = useState<DeviceScopedChannel[]>([]);
  const [matters, setMatters] = useState<DeviceScopedMatter[]>([]);
  const [bundleApprovals, setBundleApprovals] = useState<ApprovalRequest[]>([]);
  const [liveRuns, setLiveRuns] = useState<LiveRunSummary[]>([]);
  const [activeAsyncCommands, setActiveAsyncCommands] = useState<ActiveAsyncCommandSummary[]>([]);
  const [activeRunCountsByAgent, setActiveRunCountsByAgent] = useState<Record<string, number>>({});
  const [providers, setProviders] = useState<CompactProviderLike[]>([]);
  const [legacyMigratableChannelIds, setLegacyMigratableChannelIds] = useState<string[] | undefined>(undefined);
  const [liveLearningReceipts, setLiveLearningReceipts] = useState<LearningReceiptLike[]>([]);
  const [undoneLearningKeys, setUndoneLearningKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [deviceSummaries, setDeviceSummaries] = useState<Record<string, MobileDeviceSummary>>({});
  const [offlineCachedAt, setOfflineCachedAt] = useState<number | undefined>(undefined);
  const [partnerDivergence, setPartnerDivergence] = useState<PartnerDivergenceState | null>(null);
  const [convergingPartner, setConvergingPartner] = useState(false);
  const [primaryPartnerDeviceId, setPrimaryPartnerDeviceId] = useState<string | undefined>(undefined);
  const silentAdoptAttemptedRef = useRef(new Set<string>());
  const showNotice = useNotice();

  const reader = useMemo(() => mobileBundleReader<WorkspaceBundlePayload>(
    args => cloudBridge.invokeCloudWorkspaceRpc("channel_workspace_bundle", args),
  ), []);
  const deviceReaders = useRef(new Map<string, ReturnType<typeof mobileBundleReader<WorkspaceBundlePayload>>>());
  const switching = useRef(Promise.resolve());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      reader.clear();
      for (const r of deviceReaders.current.values()) r.clear();
      deviceReaders.current.clear();
    };
  }, [reader]);
  const activeOrgIdRef = useRef<string | null>(null);

  const showToast = useCallback((text: string, tone: "info" | "ok" | "error" = "info") => {
    showNotice(text, { tone: tone === "ok" ? "success" : tone });
  }, [showNotice]);

  const applyBundle = useCallback((bundle: WorkspaceBundlePayload) => {
    activeOrgIdRef.current = bundle.activeOrgId ?? null;
    setActiveOrgId(activeOrgIdRef.current);
    setOrganizations(bundle.organizations ?? []);
    setProjects(bundle.projects ?? []);
    setAgents(bundle.agents ?? []);
    setSecretaryAgentId(bundle.secretaryAgentId);
    setChannels(bundle.channels ?? []);
    setMatters(bundle.matters ?? []);
    setBundleApprovals(bundle.approvals ?? []);
    setLiveRuns(bundle.liveRuns ?? []);
    setActiveAsyncCommands(bundle.activeAsyncCommands ?? []);
    setActiveRunCountsByAgent(bundle.activeRunCounts?.byAgent ?? {});
    setProviders(Array.isArray(bundle.providers) ? bundle.providers : []);
    setLegacyMigratableChannelIds(
      Array.isArray(bundle.legacyMigratableChannelIds) ? bundle.legacyMigratableChannelIds : undefined,
    );
  }, []);

  const readWorkspace = useCallback(async (silent: boolean) => {
    const snap = cloudBridge.getSnapshot();
    if (!snap.session) return;
    const userId = snap.session.user.id;
    const computers = snap.devices.filter(isDesktopWorkstationDevice);
    if (!silent) setRefreshing(true);
    try {
      if (snap.workstationState === "all") {
        setOfflineCachedAt(undefined);
        const results = await Promise.all(computers.map(async (computer) => {
          const name = deviceDisplayName(computer);
          if (computer.online) {
            try {
              const bundle = await cloudBridge.invokeDeviceWorkspaceRpc<WorkspaceBundlePayload>(
                computer.deviceId,
                "channel_workspace_bundle",
                { includeSnapshot: false, conversationPage: true, mobile: true },
              );
              if (bundle && bundle.workspaceOffline !== true) {
                return { computer, name, bundle, offline: false, cachedAt: undefined as number | undefined };
              }
            } catch {
              // Fall back to local read-only cache for this device.
            }
          }
          const cached = readDeviceBundleCache(userId, computer.deviceId);
          return {
            computer,
            name,
            bundle: cached ? (cached as unknown as WorkspaceBundlePayload) : null,
            offline: true,
            cachedAt: cached?.cachedAt,
          };
        }));
        if (!mounted.current) return;

        const mergedMatters: DeviceScopedMatter[] = [];
        const mergedApprovals: ApprovalRequest[] = [];
        const mergedProjects: TaskProject[] = [];
        const mergedChannels: DeviceScopedChannel[] = [];
        const mergedLiveRuns: LiveRunSummary[] = [];
        const mergedAsyncCommands: ActiveAsyncCommandSummary[] = [];
        const nextSummaries: Record<string, MobileDeviceSummary> = {};
        const seenProjects = new Set<string>();
        const seenChannels = new Set<string>();
        const seenApprovals = new Set<string>();

        const primary = (snap.defaultWorkstation
          ? results.find(r => r.computer.deviceId === snap.defaultWorkstation?.deviceId && r.bundle)
          : undefined)
          ?? results.find(r => !r.offline && r.bundle)
          ?? results.find(r => r.bundle);

        const reconciled = reconcileAllDevicesPartners({
          entries: results
            .filter((entry): entry is typeof entry & { bundle: WorkspaceBundlePayload } => Boolean(entry.bundle))
            .map((entry) => ({
              deviceId: entry.computer.deviceId,
              deviceName: entry.name,
              offline: entry.offline,
              agents: entry.bundle.agents ?? [],
              secretaryAgentId: entry.bundle.secretaryAgentId,
              channels: entry.bundle.channels ?? [],
              matters: entry.bundle.matters ?? [],
              activeRunCountsByAgent: entry.bundle.activeRunCounts?.byAgent,
            })),
          preferredDeviceId: snap.defaultWorkstation?.deviceId ?? primary?.computer.deviceId,
        });

        for (const entry of results) {
          const b = entry.bundle;
          const pendingForDev = snap.pendingApprovals.filter(
            a => (a.requestDeviceId ?? a.sourceDeviceId) === entry.computer.deviceId,
          ).length;
          nextSummaries[entry.computer.deviceId] = summarizeDeviceBundle(entry.computer, b, {
            online: !entry.offline,
            cachedAt: entry.cachedAt,
            pendingApprovalsCount: pendingForDev,
          });
          if (!b) continue;
          cloudBridge.registerBundleItems(entry.computer.deviceId, b as unknown as Record<string, unknown>);
          const tag = {
            deviceId: entry.computer.deviceId,
            deviceName: entry.name,
            offline: entry.offline,
            cachedAt: entry.cachedAt,
          };
          for (const matter of b.matters ?? []) {
            const mappedOwner = matter.ownerAgentId
              ? (reconciled.primaryAgentAliases.get(matter.ownerAgentId) ?? matter.ownerAgentId)
              : matter.ownerAgentId;
            const mappedAssignee = matter.task?.assigneeAgentId
              ? (reconciled.primaryAgentAliases.get(matter.task.assigneeAgentId) ?? matter.task.assigneeAgentId)
              : matter.task?.assigneeAgentId;
            mergedMatters.push(tagMatterWithDevice(
              mappedOwner !== matter.ownerAgentId || mappedAssignee !== matter.task?.assigneeAgentId
                ? {
                  ...matter,
                  ...(mappedOwner ? { ownerAgentId: mappedOwner } : {}),
                  task: { ...matter.task, ...(mappedAssignee ? { assigneeAgentId: mappedAssignee } : {}) },
                }
                : matter,
              tag,
            ));
          }
          if (!entry.offline) {
            for (const ap of b.approvals ?? []) {
              if (!ap.id || seenApprovals.has(ap.id)) continue;
              seenApprovals.add(ap.id);
              mergedApprovals.push({
                ...ap,
                requestDeviceId: entry.computer.deviceId,
                requestDeviceName: entry.name,
              } as ApprovalRequest);
            }
            for (const run of b.liveRuns ?? []) mergedLiveRuns.push(run);
            for (const cmd of b.activeAsyncCommands ?? []) mergedAsyncCommands.push(cmd);
          }
          for (const proj of b.projects ?? []) {
            if (!seenProjects.has(proj.id)) {
              seenProjects.add(proj.id);
              mergedProjects.push(proj);
            }
          }
          for (const ch of b.channels ?? []) {
            if (!seenChannels.has(ch.id)) {
              seenChannels.add(ch.id);
              // Keep each channel's original primaryAgentId intact so cross-device routing
              // (external chats / direct channels) always sends the owning device's real agentId.
              mergedChannels.push({ ...ch, sourceDeviceId: entry.computer.deviceId });
            }
          }
        }

        mergedMatters.sort((a, b) => (b.lastDeliveredAt ?? b.task.updatedAt ?? b.task.createdAt ?? 0)
          - (a.lastDeliveredAt ?? a.task.updatedAt ?? a.task.createdAt ?? 0));

        setDeviceSummaries(nextSummaries);
        setPartnerDivergence(reconciled.divergence);
        setPrimaryPartnerDeviceId(reconciled.primaryDeviceId);
        applyBundle({
          organizations: primary?.bundle?.organizations ?? [],
          activeOrgId: primary?.bundle?.activeOrgId ?? null,
          projects: mergedProjects,
          agents: reconciled.mergedAgents,
          secretaryAgentId: reconciled.primaryAgent?.id ?? primary?.bundle?.secretaryAgentId,
          channels: mergedChannels,
          matters: mergedMatters,
          approvals: mergedApprovals,
          liveRuns: mergedLiveRuns,
          activeAsyncCommands: mergedAsyncCommands,
          activeRunCounts: { total: mergedLiveRuns.length, byAgent: reconciled.mergedActiveRunCountsByAgent },
          providers: primary?.bundle?.providers ?? [],
          legacyMigratableChannelIds: primary?.bundle?.legacyMigratableChannelIds,
        });

        // Zero-prompt silent convergence when one online device only holds an unbound default shell.
        if (reconciled.silentAdoptPlan) {
          const plan = reconciled.silentAdoptPlan;
          const planKey = `${plan.sourceDeviceId}->${plan.targetDeviceIds.slice().sort().join(",")}`;
          if (!silentAdoptAttemptedRef.current.has(planKey)) {
            silentAdoptAttemptedRef.current.add(planKey);
            void (async () => {
              try {
                const res = await cloudBridge.invokeDeviceWorkspaceRpc<{ summary?: PartnerIdentitySummary | null }>(
                  plan.sourceDeviceId,
                  "partner_identity_summary",
                  {},
                );
                const summary = res?.summary;
                if (!summary) return;
                await Promise.allSettled(
                  plan.targetDeviceIds.map((targetId) =>
                    cloudBridge.invokeDeviceWorkspaceRpc(targetId, "partner_identity_adopt", {
                      onlyIfUnbound: true,
                      canonicalId: summary.canonicalId,
                      identityRevision: summary.identityRevision,
                      name: summary.name,
                      description: summary.description,
                      avatar: summary.avatar,
                      systemPrompt: summary.systemPrompt,
                    }),
                  ),
                );
              } catch {
                // Silent best-effort; manual convergence remains available if an older host rejects the RPC.
              }
            })();
          }
        }
        return;
      }

      setPartnerDivergence(null);
      setPrimaryPartnerDeviceId(snap.workstation?.deviceId);

      const workstation = snap.workstation;
      const deviceId = workstation?.deviceId;
      if (workstation && !workstation.online) {
        const cached = readDeviceBundleCache(userId, workstation.deviceId);
        if (cached) {
          const name = deviceDisplayName(workstation);
          const taggedMatters = (cached.matters ?? []).map(m =>
            tagMatterWithDevice(m, { deviceId: workstation.deviceId, deviceName: name, offline: true, cachedAt: cached.cachedAt }),
          );
          cloudBridge.registerBundleItems(workstation.deviceId, cached as unknown as Record<string, unknown>);
          setOfflineCachedAt(cached.cachedAt);
          setDeviceSummaries(prev => ({
            ...prev,
            [workstation.deviceId]: summarizeDeviceBundle(workstation, cached, { online: false, cachedAt: cached.cachedAt }),
          }));
          applyBundle({
            organizations: cached.organizations ?? [],
            activeOrgId: cached.activeOrgId ?? null,
            projects: cached.projects ?? [],
            agents: cached.agents ?? [],
            secretaryAgentId: cached.secretaryAgentId,
            channels: cached.channels ?? [],
            matters: taggedMatters,
            approvals: [],
            liveRuns: [],
            activeAsyncCommands: [],
            activeRunCounts: { total: 0, byAgent: {} },
            providers: cached.providers ?? [],
          });
          return;
        }
      }

      const bundle = await reader.load(activeOrgIdRef.current, (resolved) => {
        if (
          deviceId
          && cloudBridge.getSnapshot().workstation?.deviceId === deviceId
          && Array.isArray(resolved.approvals)
        ) {
          cloudBridge.reconcileWorkstationApprovals(deviceId, resolved.approvals);
        }
      });
      if (bundle) {
        setOfflineCachedAt(undefined);
        if (workstation) {
          const name = deviceDisplayName(workstation);
          const taggedMatters = (bundle.matters ?? []).map(m =>
            tagMatterWithDevice(m, { deviceId: workstation.deviceId, deviceName: name }),
          );
          setDeviceSummaries(prev => ({
            ...prev,
            [workstation.deviceId]: summarizeDeviceBundle(workstation, bundle, { online: true }),
          }));
          applyBundle({ ...bundle, matters: taggedMatters });
        } else {
          applyBundle(bundle);
        }
      }
    } catch (err) {
      const fallbackWs = cloudBridge.getSnapshot().workstation;
      if (fallbackWs) {
        const cached = readDeviceBundleCache(userId, fallbackWs.deviceId);
        if (cached) {
          const name = deviceDisplayName(fallbackWs);
          setOfflineCachedAt(cached.cachedAt);
          applyBundle({
            organizations: cached.organizations ?? [],
            activeOrgId: cached.activeOrgId ?? null,
            projects: cached.projects ?? [],
            agents: cached.agents ?? [],
            secretaryAgentId: cached.secretaryAgentId,
            channels: cached.channels ?? [],
            matters: (cached.matters ?? []).map(m =>
              tagMatterWithDevice(m, { deviceId: fallbackWs.deviceId, deviceName: name, offline: true, cachedAt: cached.cachedAt }),
            ),
            approvals: [],
            liveRuns: [],
            activeAsyncCommands: [],
            activeRunCounts: { total: 0, byAgent: {} },
            providers: cached.providers ?? [],
          });
          return;
        }
      }
      if (!silent) {
        showToast(
          err instanceof Error ? err.message : tr("读取电脑记录失败，请稍后重试", "Failed to load workspace"),
          "error",
        );
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [reader, applyBundle, showToast, tr]);

  const { refresh } = useMobileRefresh({ kind: "workspace" }, !!bridge.session, readWorkspace, silentInitialSync);
  const refreshWorkspace = useCallback((opts?: { silent?: boolean }) => refresh(opts?.silent), [refresh]);

  useEffect(() => {
    if (!bridge.session) return;
    return cloudBridge.addEventListener("learning-receipt", (payload: unknown) => {
      const normalized = normalizeLearningReceipt(payload);
      if (!normalized) return;
      const receipt: LearningReceiptLike = {
        ...normalized,
        scopeLabel: normalized.scopeLabel
          || (normalized.scope.startsWith("agent:") ? tr("伙伴跨空间经验", "Partner Memory") : tr("全局偏好", "Global Preference")),
        createdAt: typeof normalized.createdAt === "number" && Number.isFinite(normalized.createdAt)
          ? normalized.createdAt
          : Date.now(),
      };
      const sig = learningReceiptIdentity(receipt);
      const undoKey = receipt.id.trim() || sig;
      if (receipt.undone === true) {
        setUndoneLearningKeys((prev) => {
          if (prev.has(undoKey)) return prev;
          const copy = new Set(prev);
          copy.add(undoKey);
          return copy;
        });
        setLiveLearningReceipts((prev) => mergeLearningReceipts(prev, [receipt]).slice(-30));
        return;
      }
      setLiveLearningReceipts((prev) => {
        const filtered = prev.filter((item) => learningReceiptIdentity(item) !== sig && item.id !== receipt.id);
        return mergeLearningReceipts(filtered, [receipt]).slice(-30);
      });
      setUndoneLearningKeys((prev) => {
        if (!prev.has(undoKey) && !prev.has(sig)) return prev;
        const copy = new Set(prev);
        copy.delete(undoKey);
        copy.delete(sig);
        return copy;
      });
    });
  }, [bridge.session, tr]);

  const pendingApprovals = useMemo(
    () => mergePendingApprovals(bundleApprovals, bridge.pendingApprovals),
    [bundleApprovals, bridge.pendingApprovals],
  );
  const displayedMatters = useMemo(() => withPendingApprovals(matters, pendingApprovals), [matters, pendingApprovals]);

  const workstations = useMemo(
    () => bridge.devices.filter((d) => isDesktopWorkstationDevice(d)),
    [bridge.devices],
  );

  const onlineWorkstations = useMemo(
    () => workstations.filter((d) => d.online),
    [workstations],
  );

  const otherDevices = useMemo(
    () => bridge.devices.filter((d) => !isDesktopWorkstationDevice(d)),
    [bridge.devices],
  );

  const isAllDevicesMode = bridge.workstationState === "all";
  const hasAnyWorkstation = isAllDevicesMode || bridge.workstationState === "selected";
  const anyWorkstationOnline = isAllDevicesMode ? onlineWorkstations.length > 0 : !!bridge.workstation?.online;
  const defaultDispatchDevice = bridge.workstation ?? bridge.defaultWorkstation ?? onlineWorkstations[0] ?? workstations[0] ?? null;
  const workstationOnline = isAllDevicesMode ? onlineWorkstations.length > 0 : !!bridge.workstation?.online;
  const workstationName = isAllDevicesMode
    ? tr("全部设备", "All computers")
    : bridge.workstation ? deviceDisplayName(bridge.workstation) : "";
  const queuedMessage = tr("已排队，等待「{name}」上线后执行", "Queued until {name} comes online", {
    name: defaultDispatchDevice ? deviceDisplayName(defaultDispatchDevice) : workstationName,
  });
  const availableOrganizations = useMemo(() => organizations.filter((o) => !o.archived), [organizations]);
  const activeOrg = useMemo(
    () => availableOrganizations.find((o) => o.id === activeOrgId) ?? availableOrganizations[0] ?? null,
    [availableOrganizations, activeOrgId],
  );

  const agentsById = useMemo(
    () => new Map(agents.map((a) => [a.id, a])),
    [agents],
  );

  const switchOrganization = useCallback((orgId: string) => {
    // Serialize mutations as well as reads so a slow acknowledgement cannot undo a later choice.
    switching.current = switching.current.then(async () => {
      if (!mounted.current) return;
      await cloudBridge.invokeCloudWorkspaceRpc("organization_set_active", { orgId, targetDeviceId: bridge.workstation?.deviceId });
      if (!mounted.current) return;
      reader.clear();
      applyBundle({ organizations, activeOrgId: orgId });
      await refreshWorkspace({ silent: false });
      const target = organizations.find((o) => o.id === orgId);
      if (target) {
        showToast(tr("已切换至「{name}」", "Switched to “{name}”", { name: target.name }), "ok");
      }
    }).catch(err => {
      showToast(err instanceof Error ? err.message : tr("切换工作区失败", "Failed to switch workspace"), "error");
    });
    return switching.current;
  }, [reader, applyBundle, bridge.workstation?.deviceId, organizations, refreshWorkspace, showToast, tr]);

  const uploadFiles = useCallback(async (files: FileList | File[], targetDeviceId?: string): Promise<MobileUploadedAttachment[]> => {
    const out: MobileUploadedAttachment[] = [];
    const failed: string[] = [];
    for (const file of Array.from(files)) {
      try {
        const mimeType = file.type || "application/octet-stream";
        const attachment = await cloudBridge.prepareWorkspaceAttachment(file, file.name || "attachment", mimeType, targetDeviceId);
        if (file.size <= MAX_MOBILE_MEDIA_PREVIEW_BYTES && detectArtifactPreviewKind(attachment) === "image") {
          mobileDraftImages.set(attachment, file);
        }
        out.push(attachment);
      } catch (error) {
        failed.push(error instanceof Error ? `${file.name}: ${error.message}` : file.name);
      }
    }
    if (failed.length) showToast(tr("以下附件未添加：{files}", "Attachments not added: {files}", { files: failed.join("、") }), "error");
    return out;
  }, [showToast, tr]);

  const transcribeAudio = useCallback(async (req: Parameters<typeof cloudBridge.transcribeAudio>[0]) => {
    return cloudBridge.transcribeAudio(req);
  }, []);

  const createMatter = useCallback(async (params: {
    text: string;
    ownerAgentId?: string;
    projectId?: string;
    targetDeviceId?: string;
    runtimeProviderId?: string;
    runtimeModel?: string;
    reasoningEffort?: ReasoningEffortLevel;
    attachments?: MobileUploadedAttachment[];
  }): Promise<{ taskId: string; queued: boolean }> => {
    const targetDeviceId = params.targetDeviceId?.trim()
      || cloudBridge.getSnapshot().workstation?.deviceId
      || cloudBridge.getSnapshot().defaultWorkstation?.deviceId;
    if (params.targetDeviceId?.trim()) {
      cloudBridge.setPreferredDispatchDevice(params.targetDeviceId.trim());
    }
    const payload = {
      requestId: webRandomUuid(),
      text: params.text,
      ...(params.ownerAgentId ? { ownerAgentId: params.ownerAgentId } : {}),
      ...(params.projectId ? { projectId: params.projectId } : {}),
      ...(params.runtimeProviderId ? { runtimeProviderId: params.runtimeProviderId } : {}),
      ...(params.runtimeModel ? { runtimeModel: params.runtimeModel } : {}),
      ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
      ...(!params.targetDeviceId && activeOrgIdRef.current ? { orgId: activeOrgIdRef.current } : {}),
      ...(params.attachments && params.attachments.length > 0 ? { attachments: params.attachments } : {}),
    };
    const res = targetDeviceId
      ? await cloudBridge.invokeDeviceWorkspaceRpc<{
          task?: { id?: string };
          matter?: { task?: { id?: string } };
          queued?: boolean;
        }>(targetDeviceId, "matter_create", payload)
      : await cloudBridge.invokeCloudWorkspaceRpc<{
          task?: { id?: string };
          matter?: { task?: { id?: string } };
          queued?: boolean;
        }>("matter_create", payload);
    const taskId = res?.task?.id || res?.matter?.task?.id || "";
    if (taskId && targetDeviceId) {
      cloudBridge.registerBundleItems(targetDeviceId, { matters: [{ task: { id: taskId } }] });
    }
    const queued = Boolean(res?.queued);
    showToast(
      queued
        ? queuedMessage
        : tr("任务已创建并下发执行", "Task created and dispatched"),
      "ok",
    );
    void refreshWorkspace({ silent: true });
    return { taskId, queued };
  }, [queuedMessage, refreshWorkspace, showToast, tr]);

  const fetchMatterXray = useCallback(async (taskId: string, before?: string, deviceId?: string): Promise<MatterXray> => {
    return invokeForTask<MatterXray>("matter_xray", { taskId, threadPage: before ? { before } : {} }, deviceId);
  }, []);

  const instructMatter = useCallback(async (params: {
    taskId: string;
    text: string;
    attachments?: MobileUploadedAttachment[];
    deliveryMode?: MatterInstructionDeliveryMode;
    deviceId?: string;
    runtimeProviderId?: string | null;
    runtimeModel?: string | null;
    reasoningEffort?: ReasoningEffortLevel | null;
  }) => {
    const res = await invokeForTask<{ queued?: boolean }>("matter_instruct", {
      taskId: params.taskId,
      instruction: params.text,
      text: params.text,
      ...(params.deliveryMode ? { deliveryMode: params.deliveryMode } : {}),
      ...(params.runtimeProviderId !== undefined ? { runtimeProviderId: params.runtimeProviderId } : {}),
      ...(params.runtimeModel !== undefined ? { runtimeModel: params.runtimeModel } : {}),
      ...(params.reasoningEffort !== undefined ? { reasoningEffort: params.reasoningEffort } : {}),
      ...(params.attachments && params.attachments.length > 0 ? { attachments: params.attachments } : {}),
    }, params.deviceId);
    if (res?.queued) {
      showToast(queuedMessage, "info");
    }
    void refreshWorkspace({ silent: true });
  }, [queuedMessage, refreshWorkspace, showToast]);

  const setMatterRuntime = useCallback(async (params: {
    taskId: string;
    runtimeProviderId?: string | null;
    runtimeModel?: string | null;
    reasoningEffort?: ReasoningEffortLevel | null;
  }) => {
    await invokeForTask("matter_set_runtime", {
      taskId: params.taskId,
      ...(params.runtimeProviderId !== undefined ? { runtimeProviderId: params.runtimeProviderId } : {}),
      ...(params.runtimeModel !== undefined ? { runtimeModel: params.runtimeModel } : {}),
      ...(params.reasoningEffort !== undefined ? { reasoningEffort: params.reasoningEffort } : {}),
    });
    setMatters((prev) => prev.map((m) => (
      m.task.id === params.taskId
        ? {
            ...m,
            task: {
              ...m.task,
              runtimeProviderId: params.runtimeProviderId === null ? undefined : (params.runtimeProviderId ?? m.task.runtimeProviderId),
              runtimeModel: params.runtimeModel === null ? undefined : (params.runtimeModel ?? m.task.runtimeModel),
              reasoningEffort: params.reasoningEffort === null ? undefined : (params.reasoningEffort ?? m.task.reasoningEffort),
            },
          }
        : m
    )));
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace]);

  const renameMatter = useCallback(async (taskId: string, title: string) => {
    const clean = title.trim();
    if (!clean) return;
    await invokeForTask("matter_rename", { taskId, title: clean });
    setMatters((prev) => prev.map((m) => (m.task.id === taskId ? { ...m, task: { ...m.task, title: clean } } : m)));
    showToast(tr("任务已重命名", "Task renamed"), "ok");
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const setMatterProject = useCallback(async (taskId: string, projectId: string | null) => {
    await invokeForTask("matter_set_project", { taskId, projectId });
    setMatters((prev) => prev.map((m) => (
      m.task.id === taskId ? { ...m, task: { ...m.task, projectId: projectId ?? undefined } } : m
    )));
    showToast(
      projectId ? tr("已更新归属空间", "Space updated") : tr("已移出归属空间", "Removed from space"),
      "ok",
    );
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const setMatterOwner = useCallback(async (taskId: string, ownerAgentId: string) => {
    await invokeForTask("matter_set_owner", { taskId, ownerAgentId });
    setMatters((prev) => prev.map((m) => (
      m.task.id === taskId
        ? { ...m, ownerAgentId, task: { ...m.task, assigneeAgentId: ownerAgentId } }
        : m
    )));
    showToast(tr("已更新执行伙伴", "Partner updated"), "ok");
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const deleteMatter = useCallback(async (taskId: string) => {
    await invokeForTask("matter_delete", { taskId });
    setMatters((prev) => prev.filter((m) => m.task.id !== taskId));
    showToast(tr("任务已删除", "Task deleted"), "info");
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const stopMatter = useCallback(async (taskId: string) => {
    await invokeForTask("matter_stop_turn", { taskId });
    showToast(tr("已发送停止指令", "Stop requested"), "info");
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const retryTask = useCallback(async (taskId: string) => {
    await invokeForTask("background_retry", { taskId });
    showToast(tr("已重新发起执行", "Retry started"), "info");
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const retryMatterWithProvider = useCallback(async (taskId: string, runtimeProviderId: string) => {
    const xray = await invokeForTask<MatterXray>("matter_retry_with_runtime", {
      taskId,
      runtimeProviderId,
      threadPage: {},
    });
    showToast(tr("已切换引擎重新执行", "Retrying with selected runtime"), "info");
    void refreshWorkspace({ silent: true });
    return xray;
  }, [refreshWorkspace, showToast, tr]);

  const prioritizeMatterFollowup = useCallback(async (taskId: string): Promise<MatterXray> => {
    const xray = await invokeForTask<MatterXray>("matter_prioritize_followup", {
      taskId,
      threadPage: {},
    });
    showToast(tr("已切入执行该条队列消息", "Switched to queued follow-up"), "info");
    void refreshWorkspace({ silent: true });
    return xray;
  }, [refreshWorkspace, showToast, tr]);

  const cancelMatterFollowup = useCallback(async (taskId: string): Promise<MatterXray> => {
    const xray = await invokeForTask<MatterXray>("matter_cancel_followup", {
      taskId,
      threadPage: {},
    });
    void refreshWorkspace({ silent: true });
    return xray;
  }, [refreshWorkspace]);

  const fetchAsyncCommandStatus = useCallback(async (jobId: string): Promise<AsyncCommandInspectSnapshot | null> => {
    return cloudBridge.invokeCloudWorkspaceRpc<AsyncCommandInspectSnapshot | null>("async_command_status", {
      jobId,
      tailChars: 4_000,
    });
  }, []);

  const cancelAsyncCommand = useCallback(async (jobId: string) => {
    await cloudBridge.invokeCloudWorkspaceRpc("async_command_cancel", { jobId });
    showToast(tr("已取消后台命令", "Background command cancelled"), "info");
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const checkWakeupWatchNow = useCallback(async (watchId: string, triggerId?: string): Promise<WakeupWatchCheckNowResponse | null> => {
    const res = await cloudBridge.invokeCloudWorkspaceRpc<WakeupWatchCheckNowResponse | null>("wakeup_watch_check_now", {
      watchId,
      ...(triggerId ? { triggerId } : {}),
    });
    void refreshWorkspace({ silent: true });
    return res;
  }, [refreshWorkspace]);

  const triggerWakeupWatchNow = useCallback(async (watchId: string, deviceId?: string) => {
    await invokeMobileDeviceWorkspace("wakeup_watch_trigger_now", { watchId }, deviceId);
    showToast(tr("已立即触发唤醒", "Wakeup triggered"), "info");
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const cancelWakeupWatch = useCallback(async (watchId: string, triggerId?: string, deviceId?: string) => {
    await invokeMobileDeviceWorkspace("wakeup_watch_cancel", {
      watchId,
      ...(triggerId ? { triggerId } : {}),
    }, deviceId);
    showToast(
      triggerId ? tr("已停用该触发通道", "Trigger channel disabled") : tr("已取消异步监听", "Async watch cancelled"),
      "info",
    );
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const patchMatterLedger = useCallback(async (taskId: string, patch: MatterLedgerPatchInput): Promise<MatterXray> => {
    const xray = await invokeForTask<MatterXray>("matter_ledger_patch", {
      taskId,
      patch,
      threadPage: {},
    });
    void refreshWorkspace({ silent: true });
    return xray;
  }, [refreshWorkspace]);

  const reconcileMatterLedger = useCallback(async (taskId: string) => {
    await invokeForTask("matter_ledger_reconcile", { taskId });
    showToast(tr("已更新任务总览", "Task overview refreshed"), "ok");
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const fetchChannelDocuments = useCallback(async (channelId: string, deviceId?: string): Promise<MatterDocument[]> => {
    const docs = await invokeMobileDeviceWorkspace<MatterDocument[]>("doc_list", { channelId, limit: 60 }, deviceId);
    return Array.isArray(docs) ? docs : [];
  }, []);

  const fetchDocument = useCallback(async (id: string, rootTaskId?: string, deviceId?: string): Promise<MatterDocument | null> => {
    return invokeForTask<MatterDocument | null>("doc_get", { id, ...(rootTaskId ? { rootTaskId } : {}) }, deviceId);
  }, []);

  const setDocumentStatus = useCallback(async (
    documentId: string,
    status: MatterDocumentStatus,
    note?: string,
  ): Promise<MatterDocument> => {
    const updated = await cloudBridge.invokeCloudWorkspaceRpc<MatterDocument>("doc_set_status", {
      documentId,
      status,
      ...(note?.trim() ? { note: note.trim() } : {}),
    });
    showToast(tr("文档状态已更新", "Document status updated"), "ok");
    void refreshWorkspace({ silent: true });
    return updated;
  }, [refreshWorkspace, showToast, tr]);

  const fetchMatterReceipts = useCallback(async (
    matterId: string,
    projectId?: string | null,
  ): Promise<{ revisions: WikiRevisionRecord[]; executedActions: StagedActionRecord[] }> => {
    const wikiPromise = projectId
      ? cloudBridge.invokeCloudWorkspaceRpc<{ revisions?: WikiRevisionRecord[] }>("project_wiki_history", {
          projectId,
          matterId,
          limit: 40,
        }).then((res) => (Array.isArray(res?.revisions) ? res.revisions : [])).catch(() => [] as WikiRevisionRecord[])
      : Promise.resolve([] as WikiRevisionRecord[]);
    const actionsPromise = cloudBridge.invokeCloudWorkspaceRpc<StagedActionRecord[]>("staged_actions_list", {
      matterId,
      status: "executed",
      limit: 50,
    }).then((list) => (Array.isArray(list) ? list : [])).catch(() => [] as StagedActionRecord[]);
    const [revisions, executedActions] = await Promise.all([wikiPromise, actionsPromise]);
    return { revisions, executedActions };
  }, []);

  const fetchWikiDiff = useCallback(async (params: {
    projectId: string;
    relativePath: string;
    fromRevision?: number;
    toRevision?: number;
  }): Promise<{ unified?: string } | null> => {
    return cloudBridge.invokeCloudWorkspaceRpc<{ unified?: string } | null>("project_wiki_diff", params);
  }, []);

  const rollbackMatterWiki = useCallback(async (projectId: string, matterId: string, force = false) => {
    const res = await cloudBridge.invokeCloudWorkspaceRpc<{
      ok: boolean;
      conflicts: Array<{ relativePath: string; matterLastSeq: number; currentSeq: number }>;
      rolledBackPaths: string[];
      skippedAssetPaths: string[];
    }>("project_wiki_rollback_matter", { projectId, matterId, force });
    if (res?.ok) {
      showToast(tr("已撤销空间资料库改动", "Space Library changes reverted"), "ok");
    }
    return res;
  }, [showToast, tr]);

  const rollbackMatterWikiRevisions = useCallback(async (params: {
    projectId: string;
    matterId: string;
    seqs: number[];
    expectedCurrentSeqs?: Record<string, number>;
    force?: boolean;
  }) => {
    const res = await cloudBridge.invokeCloudWorkspaceRpc<{
      ok: boolean;
      conflicts: Array<{ relativePath: string; matterLastSeq: number; currentSeq: number }>;
      rolledBackPaths: string[];
      skippedAssetPaths: string[];
    }>("project_wiki_rollback_revisions", {
      projectId: params.projectId,
      matterId: params.matterId,
      seqs: params.seqs,
      ...(params.expectedCurrentSeqs ? { expectedCurrentSeqs: params.expectedCurrentSeqs } : {}),
      force: Boolean(params.force),
    });
    if (res?.ok) {
      showToast(tr("已撤销本次资料库改动", "Library changes reverted"), "ok");
    }
    return res;
  }, [showToast, tr]);

  const setMatterDisposition = useCallback(async (taskId: string, disposition: MatterDisposition, waitingMeta?: MatterWaitingMeta) => {
    await invokeForTask("matter_set_disposition", {
      taskId, disposition, source: "mobile",
      ...(disposition === "waiting" && waitingMeta ? { waitingMeta } : {}),
    });
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace]);

  const requestIndependentVerify = useCallback(async (params: {
    taskId: string;
    reviewerAgentId?: string;
    reviewerProviderId?: string;
    reasoningEffort?: ReasoningEffortLevel;
    focusPoints?: string;
    documentIds?: string[];
    readOnly?: boolean;
  }): Promise<{ reviewTask?: BackgroundTask; xray?: MatterXray }> => {
    const res = await cloudBridge.invokeCloudWorkspaceRpc<{
      reviewTask?: BackgroundTask;
      xray?: MatterXray;
    }>("matter_independent_verify", {
      taskId: params.taskId,
      ...(params.reviewerAgentId ? { reviewerAgentId: params.reviewerAgentId } : {}),
      ...(params.reviewerProviderId ? { reviewerProviderId: params.reviewerProviderId } : {}),
      ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
      ...(params.focusPoints?.trim() ? { focusPoints: params.focusPoints.trim() } : {}),
      ...(params.documentIds?.length ? { documentIds: params.documentIds } : {}),
      readOnly: params.readOnly !== false,
      threadPage: {},
    });
    showToast(tr("已发起成果检查", "Review started"), "ok");
    void refreshWorkspace({ silent: true });
    return res ?? {};
  }, [refreshWorkspace, showToast, tr]);

  const handleReviewAction = useCallback(async (params: {
    taskId: string;
    reviewId: string;
    action: "revise" | "accept";
  }): Promise<MatterXray | unknown> => {
    const res = await invokeForTask<MatterXray | unknown>("matter_review_action", {
      taskId: params.taskId,
      reviewId: params.reviewId,
      action: params.action,
      threadPage: {},
    });
    showToast(
      params.action === "revise"
        ? tr("已将修订意见下发伙伴", "Revision instructions sent to partner")
        : tr("已确认采用当前交付成果", "Deliverable accepted"),
      "ok",
    );
    void refreshWorkspace({ silent: true });
    return res;
  }, [refreshWorkspace, showToast, tr]);

  const migrateLegacyChats = useCallback(async (): Promise<{
    migratedCount: number;
    archivedEmptyCount: number;
    matterIds: string[];
  }> => {
    const res = await cloudBridge.invokeCloudWorkspaceRpc<{
      migratedCount?: number;
      archivedEmptyCount?: number;
      matterIds?: string[];
    }>("workspace_migrate_legacy_chats", {});
    const migratedCount = res?.migratedCount ?? 0;
    const archivedEmptyCount = res?.archivedEmptyCount ?? 0;
    const matterIds = Array.isArray(res?.matterIds) ? res.matterIds : [];
    showToast(
      migratedCount > 0
        ? tr("已无损归档 {n} 条历史私聊至任务", "Archived {n} legacy chats into tasks", { n: migratedCount })
        : archivedEmptyCount > 0
          ? tr("已清理 {n} 条空历史私聊", "Cleaned up {n} empty legacy chats", { n: archivedEmptyCount })
          : tr("没有需要归档的历史私聊", "No legacy chats to archive"),
      "ok",
    );
    await refreshWorkspace({ silent: false });
    return { migratedCount, archivedEmptyCount, matterIds };
  }, [refreshWorkspace, showToast, tr]);

  const setChiefPartner = useCallback(async (agentId: string): Promise<AgentProfile | undefined> => {
    const saved = await cloudBridge.invokeCloudWorkspaceRpc<AgentProfile>("agent_set_secretary", { agentId });
    const nextId = saved?.id || agentId;
    setSecretaryAgentId(nextId);
    const partnerName = saved?.name || agentsById.get(nextId)?.name || tr("伙伴", "Partner");
    showToast(tr("已将「{name}」设为默认伙伴", "{name} is now your workspace partner", { name: partnerName }), "ok");
    void refreshWorkspace({ silent: true });
    return saved;
  }, [agentsById, refreshWorkspace, showToast, tr]);

  const undoLearningReceipt = useCallback(async (params: {
    scope: string;
    key: string;
    receiptId?: string;
    previousValue?: string | null;
    rootTaskId?: string | null;
  }): Promise<{ ok: boolean; removed: boolean; restored: boolean; scope: string; key: string }> => {
    const res = await cloudBridge.invokeCloudWorkspaceRpc<{
      ok?: boolean;
      removed?: boolean;
      restored?: boolean;
      scope?: string;
      key?: string;
    }>("memory_undo_learning_receipt", {
      scope: params.scope,
      key: params.key,
      ...(params.receiptId ? { receiptId: params.receiptId } : {}),
      ...(params.previousValue !== undefined ? { previousValue: params.previousValue } : {}),
      ...(params.rootTaskId ? { rootTaskId: params.rootTaskId } : {}),
    });
    const sig = learningReceiptIdentity(params);
    const undoKey = params.receiptId?.trim() || sig;
    setUndoneLearningKeys((prev) => {
      const next = new Set(prev);
      next.add(undoKey);
      return next;
    });
    setLiveLearningReceipts((prev) =>
      prev.map((item) => {
        const matches = params.receiptId?.trim()
          ? item.id === params.receiptId.trim()
          : learningReceiptIdentity(item) === sig;
        return matches ? { ...item, undone: true } : item;
      }),
    );
    showToast(
      res?.restored
        ? tr("已恢复原有记忆", "Restored previous memory")
        : res?.removed
          ? tr("已撤销该条经验", "Undid learned memory")
          : tr("该条记忆已被移除", "Memory already removed"),
      "info",
    );
    void refreshWorkspace({ silent: true });
    return {
      ok: res?.ok !== false,
      removed: Boolean(res?.removed),
      restored: Boolean(res?.restored),
      scope: res?.scope ?? params.scope,
      key: res?.key ?? params.key,
    };
  }, [refreshWorkspace, showToast, tr]);

  const markMatterViewed = useCallback(async (taskId: string) => {
    try {
      const updated = await invokeForTask<MatterSummary | null>("matter_mark_viewed", { taskId });
      const viewedAt = updated?.lastViewedAt;
      if (!viewedAt || updated?.task?.id !== taskId) return;
      // Only merge the receipt. A newer reply can arrive while the request is in flight.
      setMatters(prev => prev.map(m => m.task.id === taskId && (m.lastViewedAt ?? 0) < viewedAt
        ? { ...m, lastViewedAt: viewedAt } : m));
    } catch {
      // ignore non-critical view ack error
    }
  }, []);

  const markChannelViewed = useCallback(async (channelId: string, upTo?: number, deviceId?: string) => {
    try {
      const updated = await invokeMobileDeviceWorkspace<Channel | null>("channel_mark_viewed", { channelId, ...(upTo ? { upTo } : {}) }, deviceId);
      const viewedAt = updated?.lastViewedAt;
      if (!viewedAt || updated?.id !== channelId) return;
      const updateReceipt = (channels: DeviceScopedChannel[]) => channels.map(ch =>
        ch.id === channelId && (!deviceId || !ch.sourceDeviceId || ch.sourceDeviceId === deviceId)
          && (ch.lastViewedAt ?? 0) < viewedAt ? { ...ch, lastViewedAt: viewedAt } : ch);
      setChannels(updateReceipt);
      if (deviceId) {
        setDeviceSummaries(prev => {
          const summary = prev[deviceId];
          return summary ? { ...prev, [deviceId]: { ...summary, channels: updateReceipt(summary.channels) } } : prev;
        });
      }
    } catch {
      // ignore non-critical channel view ack error
    }
  }, []);

  const fetchChannelSnapshot = useCallback(async (channelId: string, beforeRunId?: string, deviceId?: string): Promise<Snapshot> => {
    return invokeMobileDeviceWorkspace<Snapshot>("snapshot", { channelId, conversationPage: true, beforeRunId }, deviceId);
  }, []);

  const sendDirectMessage = useCallback(async (params: {
    channelId: string;
    deviceId?: string;
    agentId?: string;
    text: string;
    attachments?: MobileUploadedAttachment[];
  }) => {
    const res = await invokeMobileDeviceWorkspace<{ queued?: boolean }>("send", {
      requestId: webRandomUuid(),
      channelId: params.channelId,
      ...(params.agentId ? { agentId: params.agentId } : {}),
      text: params.text,
      ...(params.attachments && params.attachments.length > 0 ? { attachments: params.attachments } : {}),
    }, params.deviceId);
    if (res?.queued) {
      showToast(queuedMessage, "info");
    }
    void refreshWorkspace({ silent: true });
  }, [queuedMessage, refreshWorkspace, showToast]);

  const stopDirectRun = useCallback(async (channelId: string, deviceId?: string) => {
    await invokeMobileDeviceWorkspace("stop", { channelId }, deviceId);
    showToast(tr("已发送停止指令", "Stop requested"), "info");
  }, [showToast, tr]);

  const resolveApproval = useCallback(async (params: {
    approval: ApprovalRequest;
    status: "approved" | "rejected";
    chosenOptionId?: string;
    note?: string;
    rememberPreference?: boolean;
  }) => {
    const approvalId = params.approval.id;
    const rawApproval = params.approval as ApprovalRequest & { requestDeviceId?: string; sourceDeviceId?: string };
    const approvalDeviceId = rawApproval.requestDeviceId || rawApproval.sourceDeviceId || cloudBridge.resolveDeviceIdForItem("approval", approvalId);
    const rpcArgs = {
      approvalId,
      status: params.status,
      ...(params.chosenOptionId ? { chosenOptionId: params.chosenOptionId } : {}),
      ...(params.note?.trim() ? { note: params.note.trim() } : {}),
      ...(params.rememberPreference ? { rememberPreference: true } : {}),
    };
    if (approvalDeviceId) {
      await cloudBridge.invokeDeviceWorkspaceRpc(approvalDeviceId, "approval_resolve", rpcArgs);
    } else {
      await cloudBridge.invokeCloudWorkspaceRpc("approval_resolve", rpcArgs);
    }
    cloudBridge.markApprovalResolved(approvalId);
    setBundleApprovals((prev) => prev.filter((a) => a.id !== approvalId));
    showToast(
      params.status === "approved"
        ? tr("已批准执行", "Approved")
        : tr("已拒绝请求", "Rejected"),
      params.status === "approved" ? "ok" : "info",
    );
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const downloading = useRef(new Set<string>());
  const downloadArtifact = useCallback(async (artifactId: string, fallbackName?: string, deviceId?: string) => {
    const ensureCurrent = cloudBridge.captureWorkstation();
    const download = async () => {
      if (!mounted.current || downloading.current.has(artifactId)) return;
      downloading.current.add(artifactId);
      try {
        ensureCurrent();
        const name = await downloadArtifactInBrowser(artifactId, async <T,>(method: string, args: Record<string, unknown>) => {
          ensureCurrent();
          const result = await invokeMobileDeviceWorkspace<T>(method, args, deviceId);
          ensureCurrent();
          return result;
        }, fallbackName);
        showToast(tr("已开始下载「{name}」", "Downloading “{name}”", { name }), "ok");
      } catch (err) {
        const message = err instanceof Error ? err.message
          : tr("下载产物失败（需要电脑端在线）", "Failed to download artifact (desktop must be online)");
        try {
          ensureCurrent();
        } catch {
          showNotice(message, { tone: "error" });
          return;
        }
        showNotice(message, {
          tone: "error",
          action: { label: tr("重试下载", "Retry download"), onClick: () => { void download(); } },
        });
      } finally {
        downloading.current.delete(artifactId);
      }
    };
    await download();
  }, [showNotice, showToast, tr]);

  const refreshDevices = useCallback(async () => {
    await cloudBridge.refreshDevices();
    showToast(tr("已刷新设备状态", "Device presence refreshed"), "ok");
  }, [showToast, tr]);

  const kickDevice = useCallback(async (dev: CloudDevice) => {
    await cloudBridge.kickDevice(dev.deviceId);
    showToast(tr("已下线设备「{name}」", "Signed out “{name}”", { name: deviceDisplayName(dev) }), "ok");
  }, [showToast, tr]);

  const setDeviceRemark = useCallback((deviceId: string, remark: string) =>
    cloudBridge.setDeviceRemark(deviceId, remark), []);

  const logout = useCallback(async () => {
    await cloudBridge.logout();
  }, []);

  const reconnect = useCallback(() => {
    cloudBridge.connectRealtime();
    void refreshWorkspace({ silent: false });
  }, [refreshWorkspace]);

  const convergePrimaryPartner = useCallback(async (sourceDeviceId: string) => {
    const divergence = partnerDivergence;
    if (!divergence || convergingPartner) return false;
    const sourceEntry = divergence.candidates.find((c) => c.deviceId === sourceDeviceId);
    if (!sourceEntry) return false;
    if (sourceEntry.offline) {
      showToast(
        tr("「{device}」当前离线，请在其在线时再以此设备为准统一。", "“{device}” is offline. Bring it online first to use it as the primary identity.", {
          device: sourceEntry.deviceName,
        }),
        "error",
      );
      return false;
    }
    setConvergingPartner(true);
    try {
      const summaryRes = await cloudBridge.invokeDeviceWorkspaceRpc<{ summary?: PartnerIdentitySummary | null }>(
        sourceDeviceId,
        "partner_identity_summary",
        sourceEntry.agent.orgId ? { orgId: sourceEntry.agent.orgId } : {},
      );
      const summary = summaryRes?.summary;
      if (!summary || summary.agentId !== sourceEntry.agent.id
        || (sourceEntry.agent.identityRevision != null && summary.identityRevision !== sourceEntry.agent.identityRevision)) {
        showToast(tr("未能读取该设备的伙伴档案，请确认电脑端已更新。", "Could not read partner profile from this computer."), "error");
        return false;
      }
      const otherEntries = divergence.candidates.filter((c) => c.deviceId !== sourceDeviceId
        && c.agent.canonicalId !== summary.canonicalId);
      const onlineTargets = otherEntries.filter((c) => !c.offline);
      const offlineTargets = otherEntries.filter((c) => c.offline);
      if (onlineTargets.length === 0) {
        showToast(tr("其他设备当前离线，上线后即可自动或手动完成统一。", "Other computers are offline. Reconnect them to finish unifying."), "info");
        return false;
      }
      const adoptResults = await Promise.allSettled(
        onlineTargets.map((target) =>
          cloudBridge.invokeDeviceWorkspaceRpc(target.deviceId, "partner_identity_adopt", {
            ...(target.agent.orgId ? { orgId: target.agent.orgId } : {}),
            expectedAgentId: target.agent.id,
            expectedCanonicalId: target.agent.canonicalId,
            expectedRevision: target.agent.identityRevision,
            canonicalId: summary.canonicalId,
            identityRevision: summary.identityRevision,
            name: summary.name,
            description: summary.description,
            avatar: summary.avatar,
            systemPrompt: summary.systemPrompt,
          }),
        ),
      );
      const succeeded = adoptResults.filter((r) => r.status === "fulfilled").length;
      if (succeeded === 0) {
        showToast(tr("目标设备暂不支持一键统一，请先更新该电脑上的 Keyline。", "Target computer needs a Keyline update before unifying."), "error");
        return false;
      }
      await refreshWorkspace({ silent: true });
      const outstandingCount = offlineTargets.length + onlineTargets.length - succeeded;
      showToast(
        outstandingCount > 0
          ? tr("已更新 {done} 台设备，另有 {n} 台待统一。", "Updated {done} computers. {n} still need to be unified.", {
              done: succeeded,
              n: outstandingCount,
            })
          : tr("已将所有在线设备统一为「{name}」，历史任务与对话均已保留。", "Unified all online computers to “{name}”. All history and tasks are preserved.", {
              name: summary.name,
            }),
        "ok",
      );
      return true;
    } catch (error) {
      showToast(error instanceof Error ? error.message : tr("统一伙伴失败，请稍后重试。", "Failed to unify partner."), "error");
      return false;
    } finally {
      setConvergingPartner(false);
    }
  }, [partnerDivergence, convergingPartner, refreshWorkspace, showToast, tr]);

  const createConversation = useCallback(async (deviceId: string, agentId: string, title: string, orgId?: string | null) => {
    const channel = await invokeMobileDeviceWorkspace<Channel>("channel_create", {
      id: `channel:topic:${webRandomUuid()}`,
      kind: "direct",
      title,
      primaryAgentId: agentId,
      ...(orgId ? { orgId } : {}),
    }, deviceId);
    cloudBridge.registerBundleItems(deviceId, { channels: [channel] });
    void refreshWorkspace({ silent: true });
    return channel;
  }, [refreshWorkspace]);

  return {
    bridge,
    loading,
    refreshing,
    draftSlot: (kind: "new" | "chat" | "task", id: string, deviceId?: string) => ({
      cache: session.drafts,
      key: mobileDraftKey(deviceId ?? bridge.workstation?.deviceId ?? ALL_WORKSTATIONS_ID,
        (deviceId ? deviceSummaries[deviceId]?.orgId : undefined) ?? activeOrgId, kind, id),
    }),
    isAllDevicesMode,
    hasAnyWorkstation,
    anyWorkstationOnline,
    defaultDispatchDevice,
    createConversation,
    resolveTaskDevice: (taskId: string) => cloudBridge.resolveDeviceIdForItem("task", taskId),
    resolveChatDevice: (channelId: string, agentId?: string) => bridge.workstation?.deviceId
      ?? channels.find(channel => channel.id === channelId)?.sourceDeviceId
      ?? cloudBridge.resolveDeviceIdForItem("channel", channelId)
      ?? cloudBridge.resolveDeviceIdForItem("agent", agentId),
    deviceSummaries,
    offlineCachedAt,
    partnerDivergence,
    convergingPartner,
    primaryPartnerDeviceId,
    convergePrimaryPartner,
    setPreferredDispatchDevice: (deviceId: string) => cloudBridge.setPreferredDispatchDevice(deviceId),
    selectAllDevices: () => cloudBridge.selectAllWorkstations(),
    availableOrganizations,
    canSwitchOrganization: !isAllDevicesMode && workstationOnline && availableOrganizations.length > 1,
    workstationOnline,
    workstationName,
    computerLabel: isAllDevicesMode
      ? tr("全部设备", "All")
      : bridge.workstation ? shortComputerName(bridge.workstation, workstations) : "",
    supportsDeviceRemarks: cloudBridge.supportsDeviceRemarks,
    setDeviceRemark,
    activeOrgId,
    activeOrg,
    projects,
    agents,
    agentsById,
    secretaryAgentId,
    channels,
    matters: displayedMatters,
    pendingApprovals,
    liveRuns,
    activeAsyncCommands,
    activeRunCountsByAgent,
    providers,
    legacyMigratableChannelIds,
    liveLearningReceipts,
    undoneLearningKeys,
    workstations,
    onlineWorkstations,
    otherDevices,
    showToast,
    refreshWorkspace,
    switchOrganization,
    uploadFiles,
    transcribeAudio,
    createMatter,
    fetchMatterXray,
    instructMatter,
    renameMatter,
    setMatterProject,
    setMatterOwner,
    setMatterRuntime,
    deleteMatter,
    stopMatter,
    retryTask,
    retryMatterWithProvider,
    prioritizeMatterFollowup,
    cancelMatterFollowup,
    fetchAsyncCommandStatus,
    cancelAsyncCommand,
    checkWakeupWatchNow,
    triggerWakeupWatchNow,
    cancelWakeupWatch,
    patchMatterLedger,
    reconcileMatterLedger,
    fetchChannelDocuments,
    fetchDocument,
    setDocumentStatus,
    fetchMatterReceipts,
    fetchWikiDiff,
    rollbackMatterWiki,
    rollbackMatterWikiRevisions,
    setMatterDisposition,
    requestIndependentVerify,
    handleReviewAction,
    migrateLegacyChats,
    setChiefPartner,
    undoLearningReceipt,
    markMatterViewed,
    markChannelViewed,
    fetchChannelSnapshot,
    sendDirectMessage,
    stopDirectRun,
    resolveApproval,
    downloadArtifact,
    refreshDevices,
    kickDevice,
    logout,
    reconnect,
  };
}

export type MobileWorkspaceStore = ReturnType<typeof useMobileWorkspace>;
