import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  ActiveAsyncCommandSummary,
  ActiveWakeupWatchSummary,
  AgentProfile,
  ApprovalRequest,
  Channel,
  LiveRunSummary,
  MatterDisposition,
  MatterDocument,
  MatterSummary,
  MatterWaitingMeta,
  MatterXray,
  Organization,
  Snapshot,
  TaskProject,
} from "../../../packages/agent/protocol.ts";
import { useNotice } from "../../shared/FloatingNotice";
import { withPendingApprovals } from "../../shared/matter-attention.ts";
import { useI18n } from "../../shared/i18n.ts";
import { deviceDisplayName } from "../../shared/cloud-presentation.ts";
import {
  cloudBridge,
  isDesktopWorkstationDevice,
  type CloudDevice,
} from "../cloud-bridge.ts";
import {
  mergePendingApprovals,
} from "./mobile-helpers.ts";
import { shortComputerName } from "../../shared/workstation-presentation.ts";
import { mobileDraftKey, type MobileSession } from "./mobile-session.ts";
import type { MobileUploadedAttachment } from "./MobilePrimitives.tsx";

interface WorkspaceBundlePayload {
  organizations?: Organization[];
  activeOrgId?: string | null;
  channels?: Channel[];
  agents?: AgentProfile[];
  secretaryAgentId?: string;
  approvals?: ApprovalRequest[];
  matters?: MatterSummary[];
  projects?: TaskProject[];
  documents?: MatterDocument[];
  activeRunCounts?: { total: number; byAgent: Record<string, number> };
  liveRuns?: LiveRunSummary[];
  activeAsyncCommands?: ActiveAsyncCommandSummary[];
  activeWakeupWatches?: ActiveWakeupWatchSummary[];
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
  const [channels, setChannels] = useState<Channel[]>([]);
  const [matters, setMatters] = useState<MatterSummary[]>([]);
  const [documents, setDocuments] = useState<MatterDocument[]>([]);
  const [bundleApprovals, setBundleApprovals] = useState<ApprovalRequest[]>([]);
  const [liveRuns, setLiveRuns] = useState<LiveRunSummary[]>([]);
  const [activeAsyncCommands, setActiveAsyncCommands] = useState<ActiveAsyncCommandSummary[]>([]);
  const [activeWakeupWatches, setActiveWakeupWatches] = useState<ActiveWakeupWatchSummary[]>([]);
  const [activeRunCountsByAgent, setActiveRunCountsByAgent] = useState<Record<string, number>>({});
  const showNotice = useNotice();
  const [workspaceVersion, setWorkspaceVersion] = useState(0);

  const debounceRefreshRef = useRef<number | null>(null);
  const activeOrgIdRef = useRef<string | null>(null);
  activeOrgIdRef.current = activeOrgId;

  const showToast = useCallback((text: string, tone: "info" | "ok" | "error" = "info") => {
    showNotice(text, { tone: tone === "ok" ? "success" : tone });
  }, [showNotice]);

  const applyBundle = useCallback((bundle: WorkspaceBundlePayload | null | undefined) => {
    if (!bundle || typeof bundle !== "object") return;
    if (Array.isArray(bundle.organizations)) setOrganizations(bundle.organizations);
    if (bundle.activeOrgId !== undefined) setActiveOrgId(bundle.activeOrgId);
    if (Array.isArray(bundle.projects)) setProjects(bundle.projects);
    if (Array.isArray(bundle.agents)) setAgents(bundle.agents);
    setSecretaryAgentId(bundle.secretaryAgentId);
    if (Array.isArray(bundle.channels)) setChannels(bundle.channels);
    if (Array.isArray(bundle.matters)) setMatters(bundle.matters);
    if (Array.isArray(bundle.documents)) setDocuments(bundle.documents);
    if (Array.isArray(bundle.approvals)) setBundleApprovals(bundle.approvals);
    if (Array.isArray(bundle.liveRuns)) setLiveRuns(bundle.liveRuns);
    if (Array.isArray(bundle.activeAsyncCommands)) setActiveAsyncCommands(bundle.activeAsyncCommands);
    if (Array.isArray(bundle.activeWakeupWatches)) setActiveWakeupWatches(bundle.activeWakeupWatches);
    if (bundle.activeRunCounts?.byAgent) setActiveRunCountsByAgent(bundle.activeRunCounts.byAgent);
    setWorkspaceVersion((v) => v + 1);
  }, []);

  const refreshWorkspace = useCallback(async (opts?: { orgId?: string | null; silent?: boolean }) => {
    if (!cloudBridge.getSnapshot().session) return;
    if (!opts?.silent) setRefreshing(true);
    try {
      const targetOrg = opts?.orgId !== undefined ? opts.orgId : activeOrgIdRef.current;
      const bundle = await cloudBridge.invokeCloudWorkspaceRpc<WorkspaceBundlePayload>(
        "channel_workspace_bundle",
        { includeSnapshot: false, ...(targetOrg ? { orgId: targetOrg } : {}) },
      );
      applyBundle(bundle);
    } catch (err) {
      if (!opts?.silent) {
        showToast(
          err instanceof Error ? err.message : tr("读取电脑记录失败，请稍后重试", "Failed to load workspace"),
          "error",
        );
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [applyBundle, showToast, tr]);

  useEffect(() => {
    // Team invitations and account benefits do not require an online workstation.
    void refreshWorkspace({ silent: silentInitialSync });
    const scheduleRefresh = () => {
      if (debounceRefreshRef.current !== null) return;
      debounceRefreshRef.current = window.setTimeout(() => {
        debounceRefreshRef.current = null;
        void refreshWorkspace({ silent: true });
      }, 280);
    };
    const offWorkspace = cloudBridge.addEventListener("cloud-workspace-updated", scheduleRefresh);
    const offMatter = cloudBridge.addEventListener("matter-updated", scheduleRefresh);
    return () => {
      offWorkspace();
      offMatter();
      if (debounceRefreshRef.current !== null) {
        window.clearTimeout(debounceRefreshRef.current);
        debounceRefreshRef.current = null;
      }
    };
  }, [refreshWorkspace, bridge.session?.user.id, silentInitialSync]);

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

  const workstationOnline = !!bridge.workstation?.online;
  const workstationName = bridge.workstation ? deviceDisplayName(bridge.workstation) : "";
  const queuedMessage = tr("已排队，等待「{name}」上线后执行", "Queued until {name} comes online", { name: workstationName });
  const availableOrganizations = useMemo(() => organizations.filter((o) => !o.archived), [organizations]);
  const activeOrg = useMemo(
    () => availableOrganizations.find((o) => o.id === activeOrgId) ?? availableOrganizations[0] ?? null,
    [availableOrganizations, activeOrgId],
  );

  const agentsById = useMemo(
    () => new Map(agents.map((a) => [a.id, a])),
    [agents],
  );

  const switchOrganization = useCallback(async (orgId: string) => {
    try {
      await cloudBridge.invokeCloudWorkspaceRpc("organization_set_active", { orgId });
      setActiveOrgId(orgId);
      await refreshWorkspace({ orgId, silent: false });
      const target = organizations.find((o) => o.id === orgId);
      if (target) {
        showToast(tr("已切换至「{name}」", "Switched to “{name}”", { name: target.name }), "ok");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : tr("切换工作区失败", "Failed to switch workspace"), "error");
    }
  }, [organizations, refreshWorkspace, showToast, tr]);

  const uploadFiles = useCallback(async (files: FileList): Promise<MobileUploadedAttachment[]> => {
    const out: MobileUploadedAttachment[] = [];
    for (const file of Array.from(files).slice(0, 6)) {
      const mimeType = file.type || "application/octet-stream";
      const uploaded = await cloudBridge.uploadRelayAttachment(file, file.name || "attachment", mimeType);
      out.push({
        cloudAttachmentId: uploaded.attachmentId,
        name: uploaded.filename,
        mimeType: uploaded.mimeType,
        sizeBytes: uploaded.sizeBytes,
      });
    }
    return out;
  }, []);

  const createMatter = useCallback(async (params: {
    text: string;
    ownerAgentId?: string;
    projectId?: string;
    attachments?: MobileUploadedAttachment[];
  }): Promise<{ taskId: string; queued: boolean }> => {
    const res = await cloudBridge.invokeCloudWorkspaceRpc<{
      task?: { id?: string };
      matter?: { task?: { id?: string } };
      queued?: boolean;
    }>("matter_create", {
      requestId: crypto.randomUUID(),
      text: params.text,
      ...(params.ownerAgentId ? { ownerAgentId: params.ownerAgentId } : {}),
      ...(params.projectId ? { projectId: params.projectId } : {}),
      ...(activeOrgIdRef.current ? { orgId: activeOrgIdRef.current } : {}),
      ...(params.attachments && params.attachments.length > 0 ? { attachments: params.attachments } : {}),
    });
    const taskId = res?.task?.id || res?.matter?.task?.id || "";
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

  const fetchMatterXray = useCallback(async (taskId: string, before?: string): Promise<MatterXray> => {
    return cloudBridge.invokeCloudWorkspaceRpc<MatterXray>("matter_xray", { taskId, threadPage: before ? { before } : {} });
  }, []);

  const instructMatter = useCallback(async (params: {
    taskId: string;
    text: string;
    attachments?: MobileUploadedAttachment[];
  }) => {
    const res = await cloudBridge.invokeCloudWorkspaceRpc<{ queued?: boolean }>("matter_instruct", {
      taskId: params.taskId,
      instruction: params.text,
      text: params.text,
      ...(params.attachments && params.attachments.length > 0 ? { attachments: params.attachments } : {}),
    });
    if (res?.queued) {
      showToast(queuedMessage, "info");
    }
    void refreshWorkspace({ silent: true });
  }, [queuedMessage, refreshWorkspace, showToast]);

  const stopMatter = useCallback(async (taskId: string) => {
    await cloudBridge.invokeCloudWorkspaceRpc("matter_stop_turn", { taskId });
    showToast(tr("已发送停止指令", "Stop requested"), "info");
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const setMatterDisposition = useCallback(async (taskId: string, disposition: MatterDisposition, waitingMeta?: MatterWaitingMeta) => {
    await cloudBridge.invokeCloudWorkspaceRpc("matter_set_disposition", {
      taskId, disposition, source: "mobile",
      ...(disposition === "waiting" && waitingMeta ? { waitingMeta } : {}),
    });
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace]);

  const markMatterViewed = useCallback(async (taskId: string) => {
    try {
      const updated = await cloudBridge.invokeCloudWorkspaceRpc<MatterSummary | null>("matter_mark_viewed", { taskId });
      const viewedAt = updated?.lastViewedAt;
      if (!viewedAt || updated?.task?.id !== taskId) return;
      // Only merge the receipt. A newer reply can arrive while the request is in flight.
      setMatters(prev => prev.map(m => m.task.id === taskId && (m.lastViewedAt ?? 0) < viewedAt
        ? { ...m, lastViewedAt: viewedAt } : m));
    } catch {
      // ignore non-critical view ack error
    }
  }, []);

  const fetchChannelSnapshot = useCallback(async (channelId: string, beforeRunId?: string): Promise<Snapshot> => {
    return cloudBridge.invokeCloudWorkspaceRpc<Snapshot>("snapshot", { channelId, conversationPage: true, beforeRunId });
  }, []);

  const sendDirectMessage = useCallback(async (params: {
    channelId: string;
    agentId?: string;
    text: string;
    attachments?: MobileUploadedAttachment[];
  }) => {
    const res = await cloudBridge.invokeCloudWorkspaceRpc<{ queued?: boolean }>("send", {
      requestId: crypto.randomUUID(),
      channelId: params.channelId,
      ...(params.agentId ? { agentId: params.agentId } : {}),
      text: params.text,
      ...(params.attachments && params.attachments.length > 0 ? { attachments: params.attachments } : {}),
    });
    if (res?.queued) {
      showToast(queuedMessage, "info");
    }
    void refreshWorkspace({ silent: true });
  }, [queuedMessage, refreshWorkspace, showToast]);

  const stopDirectRun = useCallback(async (channelId: string) => {
    await cloudBridge.invokeCloudWorkspaceRpc("stop", { channelId });
    showToast(tr("已发送停止指令", "Stop requested"), "info");
  }, [showToast, tr]);

  const resolveApproval = useCallback(async (params: {
    approval: ApprovalRequest;
    status: "approved" | "rejected";
    chosenOptionId?: string;
    note?: string;
  }) => {
    const approvalId = params.approval.id;
    await cloudBridge.invokeCloudWorkspaceRpc("approval_resolve", {
      approvalId,
      status: params.status,
      ...(params.chosenOptionId ? { chosenOptionId: params.chosenOptionId } : {}),
      ...(params.note?.trim() ? { note: params.note.trim() } : {}),
    });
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

  const downloadArtifact = useCallback(async (artifactId: string, fallbackName?: string) => {
    try {
      const meta = await cloudBridge.invokeCloudWorkspaceRpc<{
        id: string;
        name: string;
        mimeType?: string;
      }>("artifact_get", { id: artifactId });
      const chunks: Uint8Array[] = [];
      let offset = 0;
      for (let i = 0; i < 64; i += 1) {
        const slice = await cloudBridge.invokeCloudWorkspaceRpc<{
          base64: string;
          nextOffset: number | null;
        }>("artifact_read", { id: artifactId, offset, length: 512 * 1024 });
        if (slice?.base64) {
          const bin = atob(slice.base64);
          const bytes = new Uint8Array(bin.length);
          for (let j = 0; j < bin.length; j += 1) bytes[j] = bin.charCodeAt(j);
          chunks.push(bytes);
        }
        if (!slice || slice.nextOffset === null || slice.nextOffset <= offset) break;
        offset = slice.nextOffset;
      }
      const blob = new Blob(chunks as BlobPart[], { type: meta?.mimeType || "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = meta?.name || fallbackName || `artifact-${artifactId}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5_000);
      showToast(tr("已开始下载「{name}」", "Downloading “{name}”", { name: a.download }), "ok");
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : tr("下载产物失败（需要电脑端在线）", "Failed to download artifact (desktop must be online)"),
        "error",
      );
    }
  }, [showToast, tr]);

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

  return {
    bridge,
    loading,
    refreshing,
    workspaceVersion,
    draftSlot: (kind: "new" | "chat" | "task", id: string) => ({
      cache: session.drafts,
      key: mobileDraftKey(bridge.workstation?.deviceId ?? "", activeOrgId, kind, id),
    }),
    availableOrganizations,
    canSwitchOrganization: workstationOnline && availableOrganizations.length > 1,
    workstationOnline,
    workstationName,
    computerLabel: bridge.workstation ? shortComputerName(bridge.workstation, workstations) : "",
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
    documents,
    pendingApprovals,
    liveRuns,
    activeAsyncCommands,
    activeWakeupWatches,
    activeRunCountsByAgent,
    workstations,
    onlineWorkstations,
    otherDevices,
    showToast,
    refreshWorkspace,
    switchOrganization,
    uploadFiles,
    createMatter,
    fetchMatterXray,
    instructMatter,
    stopMatter,
    setMatterDisposition,
    markMatterViewed,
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
