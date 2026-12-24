import { downloadArtifactInBrowser } from "../../shared/remote-commands.ts";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  ActiveAsyncCommandSummary,
  AgentProfile,
  ApprovalRequest,
  Channel,
  LiveRunSummary,
  MatterDisposition,
  MatterDocument,
  MatterLedgerPatchInput,
  MatterSummary,
  MatterWaitingMeta,
  MatterXray,
  Organization,
  Snapshot,
  TaskProject,
} from "../../../packages/agent/protocol.ts";
import type { AsyncCommandInspectSnapshot } from "../../shared/async-command-presentation.ts";
import type { WakeupWatchCheckNowResponse } from "../../shared/wakeup-watch-presentation.ts";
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
import { mobileBundleReader } from "./mobile-bundle-reader.ts";
import { useMobileRefresh } from "./mobile-refresh.ts";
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
  activeRunCounts?: { total: number; byAgent: Record<string, number> };
  liveRuns?: LiveRunSummary[];
  activeAsyncCommands?: ActiveAsyncCommandSummary[];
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
  const [bundleApprovals, setBundleApprovals] = useState<ApprovalRequest[]>([]);
  const [liveRuns, setLiveRuns] = useState<LiveRunSummary[]>([]);
  const [activeAsyncCommands, setActiveAsyncCommands] = useState<ActiveAsyncCommandSummary[]>([]);
  const [activeRunCountsByAgent, setActiveRunCountsByAgent] = useState<Record<string, number>>({});
  const showNotice = useNotice();

  const reader = useMemo(() => mobileBundleReader<WorkspaceBundlePayload>(
    args => cloudBridge.invokeCloudWorkspaceRpc("channel_workspace_bundle", args),
  ), []);
  const switching = useRef(Promise.resolve());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      reader.clear();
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
  }, []);

  const readWorkspace = useCallback(async (silent: boolean) => {
    if (!cloudBridge.getSnapshot().session) return;
    if (!silent) setRefreshing(true);
    try {
      const bundle = await reader.load(activeOrgIdRef.current);
      if (bundle) applyBundle(bundle);
    } catch (err) {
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

  const uploadFiles = useCallback(async (files: FileList | File[]): Promise<MobileUploadedAttachment[]> => {
    const out: MobileUploadedAttachment[] = [];
    for (const file of Array.from(files).slice(0, 6)) {
      const mimeType = file.type || "application/octet-stream";
      out.push(await cloudBridge.prepareWorkspaceAttachment(file, file.name || "attachment", mimeType));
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

  const retryTask = useCallback(async (taskId: string) => {
    await cloudBridge.invokeCloudWorkspaceRpc("background_retry", { taskId });
    showToast(tr("已重新发起执行", "Retry started"), "info");
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const prioritizeMatterFollowup = useCallback(async (taskId: string): Promise<MatterXray> => {
    const xray = await cloudBridge.invokeCloudWorkspaceRpc<MatterXray>("matter_prioritize_followup", {
      taskId,
      threadPage: {},
    });
    showToast(tr("已切入执行该条队列消息", "Switched to queued follow-up"), "info");
    void refreshWorkspace({ silent: true });
    return xray;
  }, [refreshWorkspace, showToast, tr]);

  const cancelMatterFollowup = useCallback(async (taskId: string): Promise<MatterXray> => {
    const xray = await cloudBridge.invokeCloudWorkspaceRpc<MatterXray>("matter_cancel_followup", {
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

  const checkWakeupWatchNow = useCallback(async (watchId: string): Promise<WakeupWatchCheckNowResponse | null> => {
    const res = await cloudBridge.invokeCloudWorkspaceRpc<WakeupWatchCheckNowResponse | null>("wakeup_watch_check_now", {
      watchId,
    });
    void refreshWorkspace({ silent: true });
    return res;
  }, [refreshWorkspace]);

  const triggerWakeupWatchNow = useCallback(async (watchId: string) => {
    await cloudBridge.invokeCloudWorkspaceRpc("wakeup_watch_trigger_now", { watchId });
    showToast(tr("已立即触发唤醒", "Wakeup triggered"), "info");
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const cancelWakeupWatch = useCallback(async (watchId: string) => {
    await cloudBridge.invokeCloudWorkspaceRpc("wakeup_watch_cancel", { watchId });
    showToast(tr("已取消异步监听", "Async watch cancelled"), "info");
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const patchMatterLedger = useCallback(async (taskId: string, patch: MatterLedgerPatchInput): Promise<MatterXray> => {
    const xray = await cloudBridge.invokeCloudWorkspaceRpc<MatterXray>("matter_ledger_patch", {
      taskId,
      patch,
      threadPage: {},
    });
    void refreshWorkspace({ silent: true });
    return xray;
  }, [refreshWorkspace]);

  const reconcileMatterLedger = useCallback(async (taskId: string) => {
    await cloudBridge.invokeCloudWorkspaceRpc("matter_ledger_reconcile", { taskId });
    showToast(tr("已更新任务总览", "Task overview refreshed"), "ok");
    void refreshWorkspace({ silent: true });
  }, [refreshWorkspace, showToast, tr]);

  const fetchChannelDocuments = useCallback(async (channelId: string): Promise<MatterDocument[]> => {
    const docs = await cloudBridge.invokeCloudWorkspaceRpc<MatterDocument[]>("doc_list", {
      channelId,
      limit: 60,
    });
    return Array.isArray(docs) ? docs : [];
  }, []);

  const fetchDocument = useCallback(async (id: string, rootTaskId?: string): Promise<MatterDocument | null> => {
    return cloudBridge.invokeCloudWorkspaceRpc<MatterDocument | null>("doc_get", {
      id,
      ...(rootTaskId ? { rootTaskId } : {}),
    });
  }, []);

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

  const markChannelViewed = useCallback(async (channelId: string, upTo?: number) => {
    try {
      const updated = await cloudBridge.invokeCloudWorkspaceRpc<Channel | null>("channel_mark_viewed", {
        channelId,
        ...(upTo ? { upTo } : {}),
      });
      const viewedAt = updated?.lastViewedAt;
      if (!viewedAt || updated?.id !== channelId) return;
      setChannels(prev => prev.map(ch => ch.id === channelId && (ch.lastViewedAt ?? 0) < viewedAt
        ? { ...ch, lastViewedAt: viewedAt } : ch));
    } catch {
      // ignore non-critical channel view ack error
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
    rememberPreference?: boolean;
  }) => {
    const approvalId = params.approval.id;
    await cloudBridge.invokeCloudWorkspaceRpc("approval_resolve", {
      approvalId,
      status: params.status,
      ...(params.chosenOptionId ? { chosenOptionId: params.chosenOptionId } : {}),
      ...(params.note?.trim() ? { note: params.note.trim() } : {}),
      ...(params.rememberPreference ? { rememberPreference: true } : {}),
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

  const downloading = useRef(new Set<string>());
  const downloadArtifact = useCallback(async (artifactId: string, fallbackName?: string) => {
    if (downloading.current.has(artifactId)) return;
    downloading.current.add(artifactId);
    try {
      const ensureCurrent = cloudBridge.captureWorkstation();
      const name = await downloadArtifactInBrowser(artifactId, async <T,>(method: string, args: Record<string, unknown>) => {
        ensureCurrent();
        const result = await cloudBridge.invokeCloudWorkspaceRpc<T>(method, args);
        ensureCurrent();
        return result;
      }, fallbackName);
      showToast(tr("已开始下载「{name}」", "Downloading “{name}”", { name }), "ok");
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : tr("下载产物失败（需要电脑端在线）", "Failed to download artifact (desktop must be online)"),
        "error",
      );
    } finally {
      downloading.current.delete(artifactId);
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
    pendingApprovals,
    liveRuns,
    activeAsyncCommands,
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
    retryTask,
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
    setMatterDisposition,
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
