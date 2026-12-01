import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type FormEvent, type KeyboardEvent, type PointerEvent,
} from "react";
import {
  Button, CapsuleSelect, Card, Modal, SegmentedCapsule,
  SelectionList, SelectionListGroup, SelectionListItem, TextField, Tooltip,
} from "../../packages/ui/index.js";
import type {
  AgentMemoryMode, AgentProfile, ApprovalRequest, Artifact, BackgroundTask, Channel, ChannelRole,
  ExtensionHandoff, LightBrainConfig, MailboxMessage, QuickAction, Run, RuntimeProviderRecord, Snapshot, TaskReview,
  WorkspacePolicy,
} from "../../packages/agent/protocol.ts";
import { ExtensionViewHeader } from "../extensions/ExtensionViewHeader";
import { emptyAgentDraft, type AgentDraft, type AgentDraftAttachment } from "./agent-draft";
import { AgentArtifactCard, AgentArtifactPreview } from "./AgentArtifactPreview";
import { AgentComposer, MAX_ATTACHMENT_BYTES, type DraftUpdate } from "./AgentComposer";
import { AgentGlyph } from "./AgentGlyph";
import { AgentLoading } from "./AgentLoading";
import { AgentMarkdown } from "./AgentMarkdown";
import { AgentRunError } from "./AgentRunError";
import { AgentTaskStatus } from "./AgentTasks";
import { AgentToolDrawer } from "./AgentToolDrawer";
import { WorkbenchBackButton, WorkbenchIcon, WorkbenchPanel, useWorkbenchLayout } from "./AgentWorkbench";
import "./agent-workspace.css";

export interface AgentWorkspaceProps {
  embedded?: boolean;
  initialChannelId?: string;
  initialAgentId?: string;
  draft?: AgentDraft;
  onDraftChange?: DraftUpdate;
  searchSubmission?: AgentDraft;
  onTakeSearchSubmission?: (submission: AgentDraft) => void;
  onBack?: () => void;
  onOpenExtension?: (handoff: ExtensionHandoff, recordId?: string) => Promise<void> | void;
}

interface WorkspaceBundle {
  channels: Channel[];
  agents: AgentProfile[];
  providers: RuntimeProviderRecord[];
  lightBrain: LightBrainConfig;
  approvals: ApprovalRequest[];
  mailbox: MailboxMessage[];
  quickActions?: QuickAction[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  snapshot: Snapshot;
}

interface CliLogEntry {
  seq: number;
  stream: string;
  line: string;
  createdAt: number;
}

interface WorkspaceOpenTarget {
  channelId?: string;
  taskId?: string;
  draftText?: string;
}

type RightTab = "tasks" | "team" | "approvals" | "artifacts";

const DEFAULT_CHANNEL = "channel:general";
const LAST_CHANNEL_KEY = "keyline.agent.lastChannelId";
const RAIL_OPEN_KEY = "keyline.agent.channelRailOpen";
const clockFormatter = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

const WORKSPACE_POLICY_LABELS: Record<WorkspacePolicy, string> = {
  isolated_dir: "安全隔离（自动）",
  git_worktree: "安全隔离（自动）",
  shared: "直接修改原目录",
};

const MEMORY_MODE_LABELS: Record<AgentMemoryMode, string> = {
  read_global_write_private: "读全局偏好 · 写私有记忆",
  private_only: "完全隔离（仅私有记忆）",
  shared_global: "共享全局记忆",
};

const ROLE_LABELS: Record<ChannelRole, string> = {
  leader: "总控",
  worker: "执行",
  reviewer: "审校",
};

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function errorText(error: unknown) {
  return typeof error === "string" ? error : error instanceof Error ? error.message : "操作失败，请重试。";
}

function toBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(text);
}

async function encodeDraftAttachments(attachments: AgentDraftAttachment[]) {
  const encoded: ({ contextId: string; id: string } | { name: string; mime: string; base64: string })[] = [];
  for (const item of attachments) {
    if (item.contextId) {
      encoded.push({ contextId: item.contextId, id: item.id });
    } else if (item.file) {
      if (item.file.size > MAX_ATTACHMENT_BYTES) throw new Error("附件超过 16 MB，请缩小后重试。");
      const base64 = toBase64(await item.file.arrayBuffer());
      encoded.push({
        name: item.name || item.file.name,
        mime: item.type || item.file.type || "application/octet-stream",
        base64,
      });
    }
  }
  return encoded;
}

function readStoredChannel() {
  try { return localStorage.getItem(LAST_CHANNEL_KEY) || DEFAULT_CHANNEL; } catch { return DEFAULT_CHANNEL; }
}

function readRailPreference() {
  try { return localStorage.getItem(RAIL_OPEN_KEY) !== "false"; } catch { return true; }
}

function SidebarIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.25" strokeLinejoin="round" aria-hidden="true">
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
      <path d="M6.25 3v10" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <path d="M8 3.25v9.5M3.25 8h9.5" />
    </svg>
  );
}

function PopOutIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7.75 3.25h-4.5A1.25 1.25 0 0 0 2 4.5V12c0 .69.56 1.25 1.25 1.25h9c.69 0 1.25-.56 1.25-1.25V8.75M2 6.5h5.75m4-4.5v4.5M9.5 4.25H14" />
    </svg>
  );
}

export function AgentWorkspaceWindow({
  embedded = false,
  initialChannelId,
  initialAgentId,
  draft: controlledDraft,
  onDraftChange,
  searchSubmission,
  onTakeSearchSubmission,
  onBack,
  onOpenExtension,
}: AgentWorkspaceProps = {}) {
  const [bundle, setBundle] = useState<WorkspaceBundle | null>(null);
  const [channelId, setChannelIdState] = useState<string>(() => initialChannelId || readStoredChannel());
  const [railOpen, setRailOpen] = useState<boolean>(readRailPreference);
  const [embeddedWorkbenchOpen, setEmbeddedWorkbenchOpen] = useState(false);
  const [rightTab, setRightTab] = useState<RightTab>("tasks");
  const [pinnedTop, setPinnedTop] = useState(false);
  const [localDraft, setLocalDraft] = useState<AgentDraft>(emptyAgentDraft);
  const activeDraft = controlledDraft ?? localDraft;
  const updateDraft: DraftUpdate = useCallback((next) => {
    if (onDraftChange) onDraftChange(next);
    else setLocalDraft(next);
  }, [onDraftChange]);

  const setChannelId = useCallback((id: string) => {
    setChannelIdState(id);
    try { localStorage.setItem(LAST_CHANNEL_KEY, id); } catch { /* ignore */ }
  }, []);

  const toggleRail = useCallback(() => {
    setRailOpen((prev) => {
      const next = !prev;
      try { localStorage.setItem(RAIL_OPEN_KEY, String(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const layout = useWorkbenchLayout();
  const workbenchOpen = embedded ? embeddedWorkbenchOpen : layout.open;
  const setWorkbenchOpen = useCallback((open: boolean, remember = false) => {
    if (embedded) setEmbeddedWorkbenchOpen(open);
    else layout.show(open, remember);
  }, [embedded, layout.show]);
  const workbenchId = useId();
  const [resizingWorkbench, setResizingWorkbench] = useState(false);
  const dragStart = useRef<{ x: number; width: number } | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);
  const [showLatest, setShowLatest] = useState(false);

  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState("");
  const [cliFeedback, setCliFeedback] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [probing, setProbing] = useState(false);
  const autoDiscoveredRef = useRef(false);
  const [logsByRun, setLogsByRun] = useState<Record<string, CliLogEntry[]>>({});
  const [reviewsByTask, setReviewsByTask] = useState<Record<string, TaskReview[]>>({});
  const [previewArtifact, setPreviewArtifact] = useState<Artifact | null>(null);
  const [toolDrawerOpen, setToolDrawerOpen] = useState(false);
  const [modal, setModal] = useState<"agent" | "team" | "task" | null>(null);

  // Agent create/edit form state
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [agentName, setAgentName] = useState("");
  const [agentSlug, setAgentSlug] = useState("");
  const [agentDesc, setAgentDesc] = useState("");
  const [agentProviderId, setAgentProviderId] = useState("builtin-api");
  const [agentCwd, setAgentCwd] = useState("");
  const [agentPolicy, setAgentPolicy] = useState<WorkspacePolicy>("isolated_dir");
  const [agentMemoryMode, setAgentMemoryMode] = useState<AgentMemoryMode>("read_global_write_private");
  const [agentPrompt, setAgentPrompt] = useState("");

  // Team creation form state
  const [teamTitle, setTeamTitle] = useState("");
  const [teamCwd, setTeamCwd] = useState("");
  const [teamLeaderId, setTeamLeaderId] = useState("agent:coordinator");
  const [teamWorkerIds, setTeamWorkerIds] = useState<string[]>(["agent:coder", "agent:ppt"]);
  const [teamReviewerId, setTeamReviewerId] = useState<string>("agent:reviewer");
  const [teamMaxReviews, setTeamMaxReviews] = useState(3);

  // Task creation form state
  const [taskTitle, setTaskTitle] = useState("");
  const [taskText, setTaskText] = useState("");
  const [taskAssigneeId, setTaskAssigneeId] = useState("");
  const [taskDepId, setTaskDepId] = useState("");

  const loadBundle = useCallback(async (targetChannel?: string) => {
    const cid = targetChannel ?? channelId;
    try {
      const next = await workspaceRpc<WorkspaceBundle>("channel_workspace_bundle", { channelId: cid });
      setBundle(next);
      setError("");
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [channelId]);

  useEffect(() => {
    void loadBundle(channelId);
  }, [channelId, loadBundle]);

  useEffect(() => {
    let mounted = true;
    const applyTarget = (target: WorkspaceOpenTarget | null) => {
      if (!target || !mounted) return;
      if (target.channelId) setChannelId(target.channelId);
      if (target.draftText) {
        updateDraft((prev) => ({
          ...prev,
          text: prev.text ? `${prev.text}\n${target.draftText}` : target.draftText!,
        }));
      }
      if (target.taskId) {
        layout.show(true);
        setRightTab("tasks");
      }
    };
    void invoke<WorkspaceOpenTarget | null>("agent_workspace_take_target").then(applyTarget).catch(() => {});
    const unlisteners: (() => void)[] = [];
    void Promise.all([
      listen<Snapshot>("agent-event", (event) => {
        if (!mounted) return;
        const incoming = event.payload;
        setBundle((current) => {
          if (!current) return current;
          if (incoming.channelId && incoming.channelId !== channelId) return current;
          return { ...current, snapshot: incoming };
        });
        void loadBundle(channelId);
      }),
      listen<WorkspaceOpenTarget>("agent-workspace-open", (event) => applyTarget(event.payload)),
      listen<string>("agent-runtime-error", (event) => {
        if (mounted) setError(event.payload);
      }),
    ]).then((list) => {
      if (mounted) unlisteners.push(...list);
      else list.forEach((fn) => fn());
    });
    return () => {
      mounted = false;
      unlisteners.forEach((fn) => fn());
    };
  }, [channelId, loadBundle, setChannelId, updateDraft, layout.show]);

  useLayoutEffect(() => {
    composerRef.current?.focus({ preventScroll: true });
  }, [channelId]);

  useLayoutEffect(() => {
    const area = historyRef.current;
    if (!area) return;
    if (pinnedToBottom.current) area.scrollTop = area.scrollHeight;
  }, [bundle?.snapshot.runs, bundle?.snapshot.messages, channelId]);

  const currentChannel = useMemo(
    () => bundle?.channels.find((c) => c.id === channelId) ?? bundle?.channels[0],
    [bundle, channelId],
  );
  const agentsById = useMemo(
    () => new Map((bundle?.agents ?? []).map((a) => [a.id, a])),
    [bundle],
  );
  const providersById = useMemo(
    () => new Map((bundle?.providers ?? []).map((p) => [p.id, p])),
    [bundle],
  );

  const primaryAgent = currentChannel?.primaryAgentId ? agentsById.get(currentChannel.primaryAgentId) : undefined;
  const primaryProvider = primaryAgent ? providersById.get(primaryAgent.runtimeProviderId) : undefined;
  const runningRun = bundle?.snapshot.runs.find((r) => r.status === "running");

  const channelArtifacts = useMemo(() => {
    const map = new Map<string, Artifact>();
    for (const run of bundle?.snapshot.runs ?? []) {
      for (const art of run.artifacts) map.set(art.id, art);
    }
    for (const task of bundle?.snapshot.tasks ?? []) {
      for (const art of task.result?.artifacts ?? []) map.set(art.id, art);
    }
    return [...map.values()].sort((a, b) => b.createdAt - a.createdAt);
  }, [bundle]);

  const openExternalLink = useCallback((url: string) => {
    void invoke("agent_open_link", { url }).catch((failure) => setError(errorText(failure)));
  }, []);

  const openArtifactInWorkbench = useCallback((artifact: Artifact) => {
    setPreviewArtifact(artifact);
    setWorkbenchOpen(true);
  }, [setWorkbenchOpen]);

  const followLatest = useCallback(() => {
    pinnedToBottom.current = true;
    setShowLatest(false);
    const area = historyRef.current;
    if (area) area.scrollTop = area.scrollHeight;
  }, []);

  const openDirectForAgent = async (agent: AgentProfile) => {
    const existing = bundle?.channels.find((c) => c.kind === "direct" && c.primaryAgentId === agent.id);
    if (existing) {
      setChannelId(existing.id);
      return;
    }
    try {
      const created = await workspaceRpc<Channel>("channel_create", {
        kind: "direct",
        title: agent.name,
        description: agent.description,
        primaryAgentId: agent.id,
        defaultCwd: agent.defaultCwd,
      });
      setChannelId(created.id);
      await loadBundle(created.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const sendPayload = useCallback(async (payload: AgentDraft, targetChannelId: string) => {
    const text = payload.text.trim();
    if (!text && payload.attachments.length === 0) return false;
    setSending(true);
    setError("");
    const mentions = [...text.matchAll(/@([a-z0-9_-]{1,32})/gi)].map((m) => m[1]!.toLowerCase());
    try {
      const attachments = await encodeDraftAttachments(payload.attachments);
      await invoke("agent_send", {
        request: {
          requestId: payload.requestId || crypto.randomUUID(),
          text,
          attachments,
          channelId: targetChannelId,
          mentions,
        },
      });
      pinnedToBottom.current = true;
      await loadBundle(targetChannelId);
      return true;
    } catch (failure) {
      setError(errorText(failure));
      throw failure;
    } finally {
      setSending(false);
    }
  }, [loadBundle]);

  const resolvedInitialAgentRef = useRef<string | undefined>(undefined);
  const waitingInitialAgent = Boolean(
    initialAgentId && resolvedInitialAgentRef.current !== initialAgentId,
  );

  useEffect(() => {
    if (!initialAgentId || !bundle || resolvedInitialAgentRef.current === initialAgentId) return;
    const targetAgent = bundle.agents.find((a) => a.id === initialAgentId);
    if (!targetAgent) {
      resolvedInitialAgentRef.current = initialAgentId;
      return;
    }
    const existing = bundle.channels.find((c) => c.kind === "direct" && c.primaryAgentId === targetAgent.id);
    if (existing) {
      resolvedInitialAgentRef.current = initialAgentId;
      if (existing.id !== channelId) setChannelId(existing.id);
      return;
    }
    resolvedInitialAgentRef.current = initialAgentId;
    void workspaceRpc<Channel>("channel_create", {
      kind: "direct",
      title: targetAgent.name,
      description: targetAgent.description,
      primaryAgentId: targetAgent.id,
      defaultCwd: targetAgent.defaultCwd,
    }).then((created) => {
      setChannelId(created.id);
      return loadBundle(created.id);
    }).catch((failure) => setError(errorText(failure)));
  }, [initialAgentId, bundle, channelId, setChannelId, loadBundle]);

  const consumedSearchId = useRef<string | null>(null);
  useEffect(() => {
    if (!embedded || !searchSubmission || !currentChannel || waitingInitialAgent) return;
    if (initialChannelId && currentChannel.id !== initialChannelId) return;
    if (initialAgentId && currentChannel.primaryAgentId !== initialAgentId) return;
    if (consumedSearchId.current === searchSubmission.requestId) return;
    consumedSearchId.current = searchSubmission.requestId;
    onTakeSearchSubmission?.(searchSubmission);
    void sendPayload(searchSubmission, currentChannel.id).catch(() => {});
  }, [embedded, searchSubmission, currentChannel, waitingInitialAgent, initialChannelId, initialAgentId, onTakeSearchSubmission, sendPayload]);

  const handleComposerSubmit = async (submission: AgentDraft) => {
    if (sending || !currentChannel) return;
    const ok = await sendPayload(submission, currentChannel.id);
    if (ok) {
      updateDraft((current) => (current === submission ? emptyAgentDraft() : current));
    }
  };

  const popOutWindow = async (extraTarget: Partial<WorkspaceOpenTarget> = {}) => {
    try {
      await invoke("agent_workspace_open", {
        target: {
          channelId: currentChannel?.id ?? DEFAULT_CHANNEL,
          ...(activeDraft.text.trim() ? { draftText: activeDraft.text.trim() } : {}),
          ...extraTarget,
        },
      });
      updateDraft(emptyAgentDraft());
      onBack?.();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleStop = async (runId: string) => {
    setStopping(true);
    try {
      await invoke("agent_stop", { runId });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setStopping(false);
    }
  };

  const handleRestartChannel = async () => {
    if (!currentChannel || restarting) return;
    setRestarting(true);
    try {
      await invoke("agent_restart", { channelId: currentChannel.id });
      await loadBundle(currentChannel.id);
      composerRef.current?.focus({ preventScroll: true });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setRestarting(false);
    }
  };

  const handleResetCliSession = async () => {
    if (!currentChannel) return;
    try {
      await workspaceRpc("channel_session_reset", { channelId: currentChannel.id });
      await loadBundle(currentChannel.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleDiscoverCli = async () => {
    setProbing(true);
    setCliFeedback(null);
    setPreviewArtifact(null);
    setRightTab("team");
    setWorkbenchOpen(true);
    try {
      const providers = await workspaceRpc<RuntimeProviderRecord[]>("runtime_discover");
      await loadBundle();
      const localFound = providers.filter((p) => p.kind !== "builtin_api" && p.available);
      if (localFound.length > 0) {
        const names = localFound
          .map((p) => (p.detectedVersion ? `${p.name} (${p.detectedVersion})` : p.name))
          .join("、");
        setCliFeedback({ tone: "success", text: `已发现 ${localFound.length} 个本地 CLI：${names}` });
      } else {
        setCliFeedback({
          tone: "error",
          text: "未在 PATH 中检测到已知本地 CLI，可在「设置 → 执行器与轻脑」添加自定义命令。",
        });
      }
    } catch (failure) {
      setCliFeedback({ tone: "error", text: errorText(failure) });
    } finally {
      setProbing(false);
    }
  };

  useEffect(() => {
    if (!bundle || autoDiscoveredRef.current) return;
    autoDiscoveredRef.current = true;
    const hasLocal = bundle.providers.some((p) => p.kind !== "builtin_api");
    if (!hasLocal) {
      void workspaceRpc<RuntimeProviderRecord[]>("runtime_discover")
        .then(() => loadBundle())
        .catch(() => {});
    }
  }, [bundle, loadBundle]);

  const bindProviderToPrimaryAgent = async (provider: RuntimeProviderRecord) => {
    if (!primaryAgent) return;
    setCliFeedback(null);
    try {
      await workspaceRpc<AgentProfile>("agent_upsert", {
        id: primaryAgent.id,
        slug: primaryAgent.slug,
        name: primaryAgent.name,
        description: primaryAgent.description,
        runtimeProviderId: provider.id,
        defaultCwd: primaryAgent.defaultCwd,
        workspacePolicy: primaryAgent.workspacePolicy,
        memoryMode: primaryAgent.memoryMode,
        maxConcurrency: primaryAgent.maxConcurrency,
        avatar: primaryAgent.avatar,
        systemPrompt: primaryAgent.systemPrompt,
        runtimeOverride: primaryAgent.runtimeOverride,
        skillIds: primaryAgent.skillIds,
        extensionIds: primaryAgent.extensionIds,
        mcpPolicy: primaryAgent.mcpPolicy,
      });
      await loadBundle();
      setCliFeedback({ tone: "success", text: `已将「${primaryAgent.name}」切换为 ${provider.name}。` });
    } catch (failure) {
      setCliFeedback({ tone: "error", text: errorText(failure) });
    }
  };

  const openCreateAgentModal = (provider?: RuntimeProviderRecord) => {
    setEditingAgentId(null);
    setAgentName(provider ? provider.name.replace(/\s*CLI$/i, " 助手") : "");
    setAgentSlug(provider
      ? ((provider.preset || provider.id.replace(/^rt:/, "") || "local").toLowerCase().replace(/[^a-z0-9_-]/g, "") || "local")
      : "");
    setAgentDesc("");
    setAgentProviderId(provider?.id ?? "builtin-api");
    setAgentCwd("");
    setAgentPolicy("isolated_dir");
    setAgentMemoryMode("read_global_write_private");
    setAgentPrompt("");
    setModal("agent");
  };

  const openEditAgentModal = (agent: AgentProfile) => {
    setEditingAgentId(agent.id);
    setAgentName(agent.name);
    setAgentSlug(agent.slug);
    setAgentDesc(agent.description);
    setAgentProviderId(agent.runtimeProviderId);
    setAgentCwd(agent.defaultCwd ?? "");
    setAgentPolicy(agent.workspacePolicy === "git_worktree" ? "isolated_dir" : agent.workspacePolicy);
    setAgentMemoryMode(agent.memoryMode);
    setAgentPrompt(agent.systemPrompt);
    setModal("agent");
  };

  const openNewAgentWithProvider = (provider: RuntimeProviderRecord) => {
    openCreateAgentModal(provider);
  };

  const toggleAlwaysOnTop = async () => {
    const next = !pinnedTop;
    try {
      await invoke("agent_workspace_set_always_on_top", { alwaysOnTop: next });
      setPinnedTop(next);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const loadRunLogs = async (runId: string) => {
    try {
      const entries = await workspaceRpc<CliLogEntry[]>("run_logs", { runId, limit: 200 });
      setLogsByRun((prev) => ({ ...prev, [runId]: entries }));
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const loadTaskReviews = async (taskId: string) => {
    try {
      const list = await workspaceRpc<TaskReview[]>("task_reviews_list", { taskId });
      setReviewsByTask((prev) => ({ ...prev, [taskId]: list }));
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const resolveApproval = async (approvalId: string, status: "approved" | "rejected") => {
    try {
      await workspaceRpc("approval_resolve", { approvalId, status });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const submitAgentForm = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!agentName.trim() || !agentSlug.trim()) return;
    const existing = editingAgentId ? agentsById.get(editingAgentId) : undefined;
    try {
      const saved = await workspaceRpc<AgentProfile>("agent_upsert", {
        ...(editingAgentId ? { id: editingAgentId } : {}),
        name: agentName.trim(),
        slug: agentSlug.trim().toLowerCase(),
        description: agentDesc.trim(),
        runtimeProviderId: agentProviderId,
        defaultCwd: agentCwd.trim() || undefined,
        workspacePolicy: agentPolicy,
        memoryMode: agentMemoryMode,
        systemPrompt: agentPrompt.trim(),
        ...(existing ? {
          avatar: existing.avatar,
          maxConcurrency: existing.maxConcurrency,
          runtimeOverride: existing.runtimeOverride,
          skillIds: existing.skillIds,
          extensionIds: existing.extensionIds,
          mcpPolicy: existing.mcpPolicy,
        } : {}),
      });
      const wasEditing = Boolean(editingAgentId);
      setModal(null);
      setEditingAgentId(null);
      setAgentName("");
      setAgentSlug("");
      setAgentDesc("");
      setAgentCwd("");
      setAgentPrompt("");
      await loadBundle();
      if (wasEditing) {
        setCliFeedback({ tone: "success", text: `已保存「${saved.name}」的独立角色设定。` });
      } else {
        await openDirectForAgent(saved);
      }
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const submitTeamForm = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!teamTitle.trim()) return;
    const members: { agentId: string; role: ChannelRole }[] = [{ agentId: teamLeaderId, role: "leader" }];
    for (const id of teamWorkerIds) {
      if (id !== teamLeaderId && id !== teamReviewerId) members.push({ agentId: id, role: "worker" });
    }
    if (teamReviewerId && teamReviewerId !== teamLeaderId) {
      members.push({ agentId: teamReviewerId, role: "reviewer" });
    }
    try {
      const created = await workspaceRpc<Channel>("channel_create", {
        kind: "team",
        title: teamTitle.trim(),
        primaryAgentId: teamLeaderId,
        defaultCwd: teamCwd.trim() || undefined,
        guardrails: { maxReviewRounds: teamMaxReviews },
        members,
      });
      setModal(null);
      setTeamTitle("");
      setTeamCwd("");
      setChannelId(created.id);
      await loadBundle(created.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const submitTaskForm = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!currentChannel || !taskTitle.trim() || !taskText.trim()) return;
    try {
      const created = await invoke<BackgroundTask>("agent_task_submit", {
        request: {
          title: taskTitle.trim(),
          requestId: crypto.randomUUID(),
          text: taskText.trim(),
          attachments: [],
          channelId: currentChannel.id,
          agentId: taskAssigneeId || currentChannel.primaryAgentId,
        },
      });
      if (taskDepId) {
        await workspaceRpc("task_dependency_add", { taskId: created.id, dependsOnTaskId: taskDepId });
      }
      setModal(null);
      setTaskTitle("");
      setTaskText("");
      setTaskDepId("");
      await loadBundle(currentChannel.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const dragWorkbench = (event: PointerEvent<HTMLDivElement>, end: boolean) => {
    if (!dragStart.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    layout.resize(dragStart.current.width + dragStart.current.x - event.clientX, end);
    if (end) {
      dragStart.current = null;
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const keyResizeWorkbench = (event: KeyboardEvent<HTMLDivElement>) => {
    const values: Record<string, number> = {
      ArrowLeft: layout.width + 24,
      ArrowRight: layout.width - 24,
      Home: 300,
      End: layout.maxWidth,
    };
    if (!(event.key in values)) return;
    event.preventDefault();
    layout.resize(values[event.key], true);
  };

  const handleShellKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.repeat || event.defaultPrevented) return;
    if (event.currentTarget.querySelector("[data-tooltip-visible]")) return;
    if (modal) return; // Native <Modal> handles Escape itself
    event.preventDefault();
    if (previewArtifact) {
      setPreviewArtifact(null);
    } else if (workbenchOpen && (embedded || layout.compact)) {
      setWorkbenchOpen(false);
    } else if (embedded && onBack) {
      onBack();
    }
  };

  const teamChannels = (bundle?.channels ?? []).filter((c) => c.kind === "team");
  const pendingCount = bundle?.approvals.length ?? 0;
  const hasRuns = Boolean(bundle?.snapshot.runs.length);
  const canRestart = Boolean(hasRuns && !sending && !runningRun && !restarting);
  const selectedProvider = providersById.get(agentProviderId);
  const selectedLeader = agentsById.get(teamLeaderId);
  const selectedReviewer = teamReviewerId ? agentsById.get(teamReviewerId) : undefined;
  const selectedTaskAssignee = taskAssigneeId ? agentsById.get(taskAssigneeId) : undefined;
  const selectedDepTask = bundle?.snapshot.tasks?.find((t) => t.id === taskDepId);

  const channelListContent = (
    <>
      <div className="agent-rail-scroll">
        <div>
          <div className="agent-rail-group-head">
            <span>协作群聊</span>
            <Tooltip content="新建协作群聊" renderAnchor={(props) => (
              <Button {...props} variant="text" size="small" iconOnly aria-label="新建协作群聊"
                onClick={() => setModal("team")}>
                <PlusIcon />
              </Button>
            )} />
          </div>
          {teamChannels.length === 0 ? (
            <div className="agent-rail-empty">点击 + 创建多角色团队</div>
          ) : (
            <SelectionList className="agent-rail-list" aria-label="协作群聊">
              <SelectionListGroup>
                {teamChannels.map((ch) => (
                  <SelectionListItem key={ch.id} aria-pressed={ch.id === currentChannel?.id}
                    onClick={() => setChannelId(ch.id)}>
                    <span className="agent-rail-dot" data-kind="team" aria-hidden="true" />
                    <span className="agent-rail-item-name">{ch.title}</span>
                    <span className="agent-rail-item-meta">{ch.members?.length ?? 1}人</span>
                  </SelectionListItem>
                ))}
              </SelectionListGroup>
            </SelectionList>
          )}
        </div>

        <div>
          <div className="agent-rail-group-head">
            <span>专职智能体</span>
            <Tooltip content="新建专职智能体" renderAnchor={(props) => (
              <Button {...props} variant="text" size="small" iconOnly aria-label="新建专职智能体"
                onClick={() => openCreateAgentModal()}>
                <PlusIcon />
              </Button>
            )} />
          </div>
          <SelectionList className="agent-rail-list" aria-label="专职智能体">
            <SelectionListGroup>
              {(bundle?.agents ?? []).map((agent) => {
                const direct = bundle?.channels.find((c) => c.kind === "direct" && c.primaryAgentId === agent.id);
                const provider = providersById.get(agent.runtimeProviderId);
                const activeCount = bundle?.activeRunCounts.byAgent[agent.id] ?? 0;
                const isSelected = Boolean(direct && direct.id === currentChannel?.id);
                return (
                  <SelectionListItem key={agent.id} aria-pressed={isSelected}
                    onClick={() => { void openDirectForAgent(agent); }}>
                    <span className="agent-rail-dot" data-ready={provider?.available ? "true" : "false"} aria-hidden="true" />
                    <span className="agent-rail-item-name">{agent.name}</span>
                    <span className="agent-rail-item-meta" data-active={activeCount > 0 ? "true" : undefined}>
                      {activeCount > 0 ? `${activeCount} 运行` : (provider?.preset ?? "API")}
                    </span>
                  </SelectionListItem>
                );
              })}
            </SelectionListGroup>
          </SelectionList>
        </div>
      </div>

      <div className="agent-rail-footer">
        <Button variant="text" size="small" disabled={probing} onClick={() => { void handleDiscoverCli(); }}>
          {probing ? "探测中…" : "扫描本地 CLI"}
        </Button>
        {pendingCount > 0 && (
          <Button variant="capsule" size="small"
            onClick={() => { setRightTab("approvals"); setPreviewArtifact(null); setWorkbenchOpen(true); }}>
            审批 {pendingCount}
          </Button>
        )}
      </div>
    </>
  );

  const chatAndWorkbench = (
    <div className="agent-workspace" data-compact={layout.compact} ref={layout.container}>
      {embedded && (
        <aside className="agent-channel-rail" data-open={railOpen} aria-label="频道与智能体">
          {channelListContent}
        </aside>
      )}

      <div className="agent-main-chat" inert={layout.compact && workbenchOpen}>
        <div className="agent-conversation">
          <div className="agent-history" ref={historyRef} role="region" aria-label="对话记录" tabIndex={0}
            onScroll={(event) => {
              const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
              pinnedToBottom.current = scrollHeight - scrollTop - clientHeight < 52;
              setShowLatest(!pinnedToBottom.current);
            }}>
            <div className="agent-history-inner">
              {!bundle && !error ? (
                <AgentLoading label="正在读取智能体工作台…" />
              ) : !hasRuns ? (
                <div className="agent-empty">
                  <AgentGlyph size={26} />
                  <h2>{currentChannel?.title ?? "有什么想问的？"}</h2>
                  <p>
                    {currentChannel?.description
                      || primaryAgent?.description
                      || "输入目标开始协作，支持拖入文件、粘贴图片与复用本机 CLI 执行器。"}
                  </p>
                </div>
              ) : (
                bundle!.snapshot.runs.map((run: Run) => {
                  const runMessages = bundle!.snapshot.messages.filter((m) => m.runId === run.id);
                  const prompts = runMessages.filter((m) => m.role === "user");
                  const replies = runMessages.filter((m) => m.role === "assistant");
                  const runAgent = run.agentId ? agentsById.get(run.agentId) : undefined;
                  const logs = logsByRun[run.id];
                  const showSender = currentChannel?.kind === "team" || Boolean(run.runtimeKind && run.runtimeKind !== "builtin_api");
                  return (
                    <div key={run.id} className="agent-turn">
                      {prompts.map((msg) => (
                        <article key={msg.id} className="agent-message" data-role="user" aria-label="你">
                          <div className="agent-message-body">
                            {msg.text && <p className="agent-user-text">{msg.text}</p>}
                            {Boolean(msg.attachments?.length) && (
                              <div className="agent-attachments">
                                {msg.attachments.map((att) => <span key={att.id}><b>{att.name}</b></span>)}
                              </div>
                            )}
                          </div>
                        </article>
                      ))}

                      {(replies.length > 0 || run.status === "failed" || run.status === "stopped" || run.artifacts.length > 0 || (run.runtimeKind && run.runtimeKind !== "builtin_api")) && (
                        <div className="agent-reply">
                          {replies.map((msg) => (
                            <article key={msg.id} className="agent-message" data-role="assistant"
                              aria-label={runAgent?.name ?? "Agent"}>
                              <AgentGlyph size={18} />
                              <div className="agent-message-body">
                                {showSender && (
                                  <div className="agent-msg-sender">
                                    <strong>{runAgent?.name ?? "Agent"}</strong>
                                    {run.runtimeKind && run.runtimeKind !== "builtin_api" && (
                                      <span>{run.runtimeKind}</span>
                                    )}
                                    <time>{clockFormatter.format(msg.createdAt)}</time>
                                  </div>
                                )}
                                <AgentMarkdown text={msg.text} incomplete={run.status === "running"}
                                  onOpenLink={openExternalLink} />
                              </div>
                            </article>
                          ))}

                          {(run.artifacts.length > 0 || (run.extensions && run.extensions.length > 0)) && (
                            <div className="agent-artifacts">
                              {run.artifacts.map((art) => (
                                <AgentArtifactCard key={art.id} artifact={art}
                                  onOpenPreview={() => openArtifactInWorkbench(art)} />
                              ))}
                              {run.extensions?.map((ext) => (
                                <div key={`${ext.extensionId}:${ext.title}:${ext.input}`} className="agent-artifact">
                                  <span className="agent-artifact-name">{ext.title}</span>
                                  {onOpenExtension && (
                                    <Button variant="capsule" onClick={() => { void onOpenExtension(ext); }}>打开</Button>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}

                          {run.runtimeKind && run.runtimeKind !== "builtin_api" && (
                            <details className="agent-disclosure agent-run-progress"
                              onToggle={(e) => { if (e.currentTarget.open && !logs) void loadRunLogs(run.id); }}>
                              <summary className="agent-run-summary">
                                <span>终端输出 ({run.runtimeKind})</span>
                                <span className="keyline-disclosure-chevron agent-disclosure-chevron" aria-hidden="true" />
                              </summary>
                              {logs ? (
                                logs.length > 0 ? (
                                  <pre className="agent-cli-log">
                                    {logs.map((l) => `[${l.stream}] ${l.line}`).join("\n")}
                                  </pre>
                                ) : (
                                  <div className="agent-wb-card-meta">暂无终端日志</div>
                                )
                              ) : (
                                <div className="agent-wb-card-meta">正在读取日志…</div>
                              )}
                            </details>
                          )}

                          {run.status === "failed" && (
                            <div className="agent-run-outcome"><AgentRunError error={run.error} /></div>
                          )}
                          {(run.status === "stopped" || run.status === "interrupted") && (
                            <div className="agent-run-outcome" role="status">
                              {run.error || (run.status === "stopped" ? "已停止" : "上次运行已中断")}
                            </div>
                          )}
                        </div>
                      )}

                      {run.restartAfter !== undefined && (
                        <div className="agent-restart-divider" role="separator">
                          <span>重新开始 · <time>{clockFormatter.format(run.restartAfter)}</time></span>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {showLatest && hasRuns && (
            <Button variant="glass" size="large" iconOnly className="agent-latest"
              aria-label="回到底部" title="回到底部" onClick={followLatest}>
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
                stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 3.25v9.5m-4-4 4 4 4-4" />
              </svg>
            </Button>
          )}
        </div>

        {currentChannel?.kind === "team" && currentChannel.members && currentChannel.members.length > 0 && (
          <div className="agent-mentions-bar" role="group" aria-label="点名团队成员">
            <span className="agent-mentions-label">点名</span>
            {currentChannel.members.map((member) => {
              const a = agentsById.get(member.agentId);
              if (!a) return null;
              return (
                <Button key={a.id} variant="text" size="small"
                  onClick={() => {
                    updateDraft((prev) => ({ ...prev, text: `${prev.text}${prev.text ? " " : ""}@${a.slug} ` }));
                    composerRef.current?.focus({ preventScroll: true });
                  }}>
                  @{a.slug}
                </Button>
              );
            })}
          </div>
        )}

        <AgentToolDrawer
          open={toolDrawerOpen}
          quickActions={bundle?.quickActions ?? []}
          currentDraftText={activeDraft.text}
          onClose={() => setToolDrawerOpen(false)}
          onInsertText={(text, replace) => {
            updateDraft((prev) => ({
              ...prev,
              text: replace ? text : (prev.text.trim() ? `${prev.text.trimEnd()}\n\n${text}` : text),
            }));
            composerRef.current?.focus({ preventScroll: true });
          }}
          onInsertAttachment={(attachment) => {
            updateDraft((prev) => ({ ...prev, attachments: [...prev.attachments, attachment] }));
            composerRef.current?.focus({ preventScroll: true });
          }}
          onOpenExtension={onOpenExtension}
          onNotice={(msg) => setError(msg)}
        />

        <AgentComposer
          composer={composerRef}
          draft={activeDraft}
          onDraftChange={updateDraft}
          label="消息"
          placeholder={currentChannel?.kind === "team"
            ? "给协作群下达目标，或输入 @slug 点名专职智能体…"
            : `向 ${primaryAgent?.name ?? "智能体"} 提问，或拖入文件 / 粘贴图片…`}
          pending={sending}
          available={Boolean(bundle && currentChannel && !sending && !runningRun && !restarting)}
          notice={error || undefined}
          showStop={Boolean(runningRun)}
          onSubmit={handleComposerSubmit}
          onOpenTask={() => { setRightTab("tasks"); setPreviewArtifact(null); setWorkbenchOpen(true); }}
          onOpenMessage={() => {}}
          leadingAction={(
            <>
              <Tooltip placement="up" content="呼出顺手小工具、剪贴板快插与快捷指令模板"
                renderAnchor={(props) => (
                  <Button {...props} variant="text" aria-expanded={toolDrawerOpen}
                    onClick={() => setToolDrawerOpen((open) => !open)}>
                    小工具
                  </Button>
                )} />
              {hasRuns && (
                <Tooltip className="agent-composer-restart" placement="up"
                  content="从这里开启新上下文，历史消息和记忆都保留。"
                  renderAnchor={(props) => (
                    <Button {...props} variant="text" disabled={!canRestart} aria-busy={restarting}
                      onClick={() => { void handleRestartChannel(); }}>
                      重新开始
                    </Button>
                  )} />
              )}
              {primaryProvider && primaryProvider.kind !== "builtin_api" && (
                <Tooltip placement="up" content="清空本地 CLI 的持久会话 ID，下次执行重新开启会话。"
                  renderAnchor={(props) => (
                    <Button {...props} variant="text" onClick={() => { void handleResetCliSession(); }}>
                      重置 CLI 会话
                    </Button>
                  )} />
              )}
            </>
          )}
          runActions={runningRun ? (
            <Button variant="filled" iconOnly disabled={stopping}
              aria-label={stopping ? "正在停止" : "停止"} title="停止"
              onClick={() => { void handleStop(runningRun.id); }}>
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                <rect x="4" y="4" width="8" height="8" rx="1.5" />
              </svg>
            </Button>
          ) : undefined}
        />
      </div>

      {/* Right Column: Native Frosted WorkbenchPanel */}
      <aside className="agent-workbench" id={workbenchId} aria-label="协作工作台"
        data-open={workbenchOpen} data-resizing={resizingWorkbench || undefined}
        inert={!workbenchOpen}
        style={{ "--workbench-width": `${layout.width}px` } as CSSProperties}>
        {!layout.compact && (
          <div className="agent-workbench-divider" role="separator" aria-label="调整工作台宽度"
            aria-orientation="vertical" aria-valuemin={300} aria-valuemax={layout.maxWidth} aria-valuenow={layout.width}
            tabIndex={0}
            onPointerDown={(event) => {
              if (event.button !== 0 || !event.isPrimary) return;
              event.preventDefault();
              event.currentTarget.focus({ preventScroll: true });
              setResizingWorkbench(true);
              dragStart.current = { x: event.clientX, width: layout.width };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => dragWorkbench(event, false)}
            onPointerUp={(event) => dragWorkbench(event, true)}
            onLostPointerCapture={() => { dragStart.current = null; setResizingWorkbench(false); }}
            onKeyDown={keyResizeWorkbench}
            onDoubleClick={() => layout.resize(376, true)} />
        )}

        <WorkbenchPanel>
          <header className="agent-workbench-bar">
            {previewArtifact ? (
              <>
                <WorkbenchBackButton label="返回工作台" onClick={() => setPreviewArtifact(null)} />
                <h2 title={previewArtifact.name}>{previewArtifact.name || "成果预览"}</h2>
              </>
            ) : (
              <SegmentedCapsule aria-label="工作台视图">
                <Button variant="capsule" aria-pressed={rightTab === "tasks"} onClick={() => setRightTab("tasks")}>
                  任务
                </Button>
                <Button variant="capsule" aria-pressed={rightTab === "team"} onClick={() => setRightTab("team")}>
                  团队
                </Button>
                <Button variant="capsule" aria-pressed={rightTab === "approvals"} onClick={() => setRightTab("approvals")}>
                  审批{pendingCount > 0 && <span className="agent-wb-approval-count">{pendingCount}</span>}
                </Button>
                <Button variant="capsule" aria-pressed={rightTab === "artifacts"} onClick={() => setRightTab("artifacts")}>
                  产物
                </Button>
              </SegmentedCapsule>
            )}
          </header>

          {previewArtifact ? (
            <AgentArtifactPreview key={previewArtifact.id} artifact={previewArtifact} onOpenLink={openExternalLink} />
          ) : (
            <div className="agent-workbench-scroll">
              {rightTab === "tasks" && (
                <>
                  <div className="agent-wb-section-head">
                    <span>频道任务 ({bundle?.snapshot.tasks?.length ?? 0})</span>
                    <Button variant="text" size="small" onClick={() => setModal("task")}>+ 派单</Button>
                  </div>
                  {(bundle?.snapshot.tasks ?? []).length === 0 ? (
                    <div className="agent-index-empty">
                      <h3>暂无后台或协作任务</h3>
                      <p>在协作群下达目标，或点击右上角「+ 派单」指定专职智能体执行。</p>
                    </div>
                  ) : (
                    (bundle?.snapshot.tasks ?? []).map((task) => {
                      const assignee = task.assigneeAgentId ? agentsById.get(task.assigneeAgentId) : undefined;
                      const reviewer = task.reviewerAgentId ? agentsById.get(task.reviewerAgentId) : undefined;
                      const reviews = reviewsByTask[task.id];
                      const taskLogs = task.runId ? logsByRun[task.runId] : undefined;
                      return (
                        <Card key={task.id} className="agent-wb-card">
                          <div className="agent-wb-card-head">
                            <span className="agent-wb-card-title">{task.title}</span>
                            <AgentTaskStatus status={task.status} mode={task.mode} />
                          </div>
                          <div className="agent-wb-card-meta">
                            负责：{assignee?.name ?? "通用助手"}
                            {reviewer ? ` · 审校：${reviewer.name} (${task.reviewRound ?? 0}/${task.maxReviewRounds ?? 3})` : ""}
                          </div>
                          {task.dependsOn && task.dependsOn.length > 0 && (
                            <div className="agent-wb-card-meta">前置依赖：{task.dependsOn.length} 项任务</div>
                          )}
                          {task.error && <AgentRunError error={task.error} />}
                          <div className="agent-wb-card-actions">
                            <Button variant="text" size="small" onClick={() => { void loadTaskReviews(task.id); }}>
                              审校记录
                            </Button>
                            {task.runId && (
                              <Button variant="text" size="small" onClick={() => { void loadRunLogs(task.runId!); }}>
                                终端日志
                              </Button>
                            )}
                          </div>
                          {reviews && (
                            <div className="agent-wb-review-list">
                              {reviews.length === 0 ? (
                                <span>暂无审校记录</span>
                              ) : reviews.map((r) => (
                                <div key={r.id}>第 {r.round} 轮 · {r.verdict}：{r.summary || "待裁决"}</div>
                              ))}
                            </div>
                          )}
                          {taskLogs && taskLogs.length > 0 && (
                            <pre className="agent-cli-log">
                              {taskLogs.map((l) => `[${l.stream}] ${l.line}`).join("\n")}
                            </pre>
                          )}
                        </Card>
                      );
                    })
                  )}
                </>
              )}

              {rightTab === "team" && (
                <>
                  <div className="agent-wb-section-head">
                    <span>频道成员与执行器</span>
                    <Button variant="text" size="small"
                      onClick={() => { void invoke("show_settings", { page: "agent" }).catch(() => {}); }}>
                      配置执行器
                    </Button>
                  </div>
                  {(currentChannel?.members ?? (primaryAgent ? [{
                    channelId: currentChannel?.id ?? DEFAULT_CHANNEL,
                    agentId: primaryAgent.id,
                    role: "leader" as ChannelRole,
                    autoParticipate: true,
                    addedAt: 0,
                  }] : [])).map((m) => {
                    const a = agentsById.get(m.agentId);
                    if (!a) return null;
                    const p = providersById.get(a.runtimeProviderId);
                    return (
                      <Card key={a.id} className="agent-wb-card">
                        <div className="agent-wb-card-head">
                          <span className="agent-wb-card-title">{a.name} (@{a.slug})</span>
                          <span className="agent-wb-role-pill" data-tone="accent">{ROLE_LABELS[m.role]}</span>
                        </div>
                        {a.description && <div className="agent-wb-card-meta">{a.description}</div>}
                        <div className="agent-wb-card-meta">
                          执行器：{p?.name ?? a.runtimeProviderId} ({p?.available ? "可用" : "未就绪"}) · {WORKSPACE_POLICY_LABELS[a.workspacePolicy]}
                        </div>
                        <div className="agent-wb-card-meta">
                          记忆：{MEMORY_MODE_LABELS[a.memoryMode]}
                        </div>
                        <div className="agent-wb-card-actions">
                          <Button variant="text" size="small" onClick={() => openEditAgentModal(a)}>
                            编辑设定
                          </Button>
                        </div>
                      </Card>
                    );
                  })}

                  <div className="agent-wb-section-head" style={{ marginTop: 6 }}>
                    <span>本地执行器 ({(bundle?.providers ?? []).filter((p) => p.available).length}/{(bundle?.providers ?? []).length})</span>
                    <Button variant="text" size="small" disabled={probing} onClick={() => { void handleDiscoverCli(); }}>
                      {probing ? "扫描中…" : "重新扫描"}
                    </Button>
                  </div>
                  {cliFeedback && (
                    <p className="agent-wb-feedback" data-tone={cliFeedback.tone} role={cliFeedback.tone === "error" ? "alert" : "status"}>
                      {cliFeedback.text}
                    </p>
                  )}
                  {(bundle?.providers ?? []).map((provider) => {
                    const isCurrent = Boolean(primaryAgent && primaryAgent.runtimeProviderId === provider.id);
                    return (
                      <Card key={provider.id} className="agent-wb-card">
                        <div className="agent-wb-card-head">
                          <span className="agent-wb-provider-name">
                            <span className="agent-rail-dot" data-ready={provider.available ? "true" : "false"} aria-hidden="true" />
                            <span className="agent-wb-card-title">{provider.name}</span>
                          </span>
                          <span className="agent-wb-role-pill" data-tone={isCurrent ? "accent" : undefined}>
                            {isCurrent ? "当前使用" : (provider.available ? "可用" : "未检测到")}
                          </span>
                        </div>
                        <div className="agent-wb-card-meta">
                          {provider.detectedVersion ? `${provider.detectedVersion}` : provider.kind === "builtin_api" ? "Keyline 内置 AI 服务" : "本地命令"}
                          {provider.command ? ` · ${provider.command}` : ""}
                        </div>
                        {provider.available && (
                          <div className="agent-wb-card-actions">
                            {primaryAgent && !isCurrent && (
                              <Button variant="text" size="small" onClick={() => { void bindProviderToPrimaryAgent(provider); }}>
                                用于「{primaryAgent.name}」
                              </Button>
                            )}
                            {provider.kind !== "builtin_api" && (
                              <Button variant="text" size="small" onClick={() => openNewAgentWithProvider(provider)}>
                                新建角色
                              </Button>
                            )}
                          </div>
                        )}
                      </Card>
                    );
                  })}
                </>
              )}

              {rightTab === "approvals" && (
                <>
                  <div className="agent-wb-section-head">
                    <span>待审批操作 ({pendingCount})</span>
                  </div>
                  {pendingCount === 0 ? (
                    <div className="agent-index-empty">
                      <h3>当前没有待审批项</h3>
                      <p>需要高风险操作确认或审校升级时，会在这里通知你处理。</p>
                    </div>
                  ) : (
                    (bundle?.approvals ?? []).map((item) => {
                      const detailText = typeof item.detail?.summary === "string"
                        ? item.detail.summary
                        : typeof item.detail?.reason === "string"
                          ? item.detail.reason
                          : Object.keys(item.detail ?? {}).length > 0
                            ? JSON.stringify(item.detail)
                            : "";
                      return (
                        <Card key={item.id} className="agent-wb-card">
                          <div className="agent-wb-card-head">
                            <span className="agent-wb-card-title">{item.title}</span>
                            <span className="agent-wb-role-pill">{item.actionKind}</span>
                          </div>
                          {detailText && <div className="agent-wb-card-meta">{detailText}</div>}
                          <div className="agent-wb-card-actions">
                            <Button variant="text" size="small"
                              onClick={() => { void resolveApproval(item.id, "rejected"); }}>
                              拒绝
                            </Button>
                            <Button variant="filled" size="small"
                              onClick={() => { void resolveApproval(item.id, "approved"); }}>
                              批准放行
                            </Button>
                          </div>
                        </Card>
                      );
                    })
                  )}
                </>
              )}

              {rightTab === "artifacts" && (
                <>
                  <div className="agent-wb-section-head">
                    <span>频道产物 ({channelArtifacts.length})</span>
                  </div>
                  {channelArtifacts.length === 0 ? (
                    <div className="agent-index-empty">
                      <h3>暂无生成文件</h3>
                      <p>智能体产出的代码、PPT、文档或媒体文件会归集在这里供随时预览。</p>
                    </div>
                  ) : (
                    <div className="agent-artifacts">
                      {channelArtifacts.map((art) => (
                        <AgentArtifactCard key={art.id} artifact={art}
                          onOpenPreview={() => openArtifactInWorkbench(art)} />
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </WorkbenchPanel>
      </aside>
    </div>
  );

  const modals = (
    <>
      {modal === "agent" && <Modal
        open
        className="agent-form-modal"
        title={editingAgentId ? `编辑「${agentName || "智能体"}」设定` : "新建专职智能体"}
        description="每个智能体拥有独立的执行器、工作区隔离策略、记忆隔离模式与专属角色提示词。"
        onCancel={() => { setModal(null); setEditingAgentId(null); }}
        actions={(
          <>
            <Button variant="text" onClick={() => { setModal(null); setEditingAgentId(null); }}>取消</Button>
            <Button variant="filled" className="agent-modal-primary"
              disabled={!agentName.trim() || !agentSlug.trim()}
              onClick={() => { void submitAgentForm(); }}>
              {editingAgentId ? "保存设定" : "创建"}
            </Button>
          </>
        )}
      >
        <form className="agent-modal-form" onSubmit={(e) => { void submitAgentForm(e); }}>
          <div className="agent-modal-grid">
            <div className="agent-modal-field">
              <label htmlFor="agent-name">名称</label>
              <TextField id="agent-name" required autoFocus value={agentName} placeholder="例如：前端工程师"
                onChange={(e) => setAgentName(e.target.value)} />
            </div>
            <div className="agent-modal-field">
              <label htmlFor="agent-slug">调用名 (@slug)</label>
              <TextField id="agent-slug" required value={agentSlug} placeholder="例如：frontend"
                onChange={(e) => setAgentSlug(e.target.value)} />
            </div>
          </div>

          <div className="agent-modal-field">
            <label htmlFor="agent-desc">职责说明</label>
            <TextField id="agent-desc" value={agentDesc} placeholder="简述擅长场景"
              onChange={(e) => setAgentDesc(e.target.value)} />
          </div>

          <div className="agent-modal-grid">
            <div className="agent-modal-field">
              <label htmlFor="agent-provider">独立执行器</label>
              <CapsuleSelect id="agent-provider" className="agent-modal-select" variant="compact"
                selectedLabel={selectedProvider ? `${selectedProvider.name}${selectedProvider.available ? "" : " (未就绪)"}` : "选择执行器"}
                value={agentProviderId}
                onChange={(e) => setAgentProviderId(e.target.value)}>
                {(bundle?.providers ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}{p.available ? "" : " (未就绪)"}
                  </option>
                ))}
              </CapsuleSelect>
            </div>
            <div className="agent-modal-field">
              <label htmlFor="agent-policy">工作区方式</label>
              <CapsuleSelect id="agent-policy" className="agent-modal-select" variant="compact"
                selectedLabel={WORKSPACE_POLICY_LABELS[agentPolicy]}
                value={agentPolicy === "git_worktree" ? "isolated_dir" : agentPolicy}
                onChange={(e) => setAgentPolicy(e.target.value as WorkspacePolicy)}>
                <option value="isolated_dir">{WORKSPACE_POLICY_LABELS.isolated_dir}</option>
                <option value="shared">{WORKSPACE_POLICY_LABELS.shared}</option>
              </CapsuleSelect>
            </div>
          </div>

          <div className="agent-modal-grid">
            <div className="agent-modal-field">
              <label htmlFor="agent-memory-mode">记忆隔离模式</label>
              <CapsuleSelect id="agent-memory-mode" className="agent-modal-select" variant="compact"
                selectedLabel={MEMORY_MODE_LABELS[agentMemoryMode]}
                value={agentMemoryMode}
                onChange={(e) => setAgentMemoryMode(e.target.value as AgentMemoryMode)}>
                <option value="read_global_write_private">{MEMORY_MODE_LABELS.read_global_write_private}</option>
                <option value="private_only">{MEMORY_MODE_LABELS.private_only}</option>
                <option value="shared_global">{MEMORY_MODE_LABELS.shared_global}</option>
              </CapsuleSelect>
            </div>
            <div className="agent-modal-field">
              <label htmlFor="agent-cwd">默认工作目录（可选）</label>
              <TextField id="agent-cwd" value={agentCwd} placeholder="/path/to/workspace"
                onChange={(e) => setAgentCwd(e.target.value)} />
            </div>
          </div>

          <div className="agent-modal-field">
            <label htmlFor="agent-prompt">专属角色提示词</label>
            <textarea id="agent-prompt" className="keyline-input agent-modal-textarea" rows={4}
              value={agentPrompt} placeholder="定义该智能体的身份、专业方向、输出规范与边界…"
              onChange={(e) => setAgentPrompt(e.target.value)} />
          </div>
        </form>
      </Modal>}

      {modal === "team" && <Modal
        open
        className="agent-form-modal"
        title="新建协作群聊"
        description="组建多角色团队，总控自动拆解任务、分配专职执行器并在交付前触发审校闭环。"
        onCancel={() => setModal(null)}
        actions={(
          <>
            <Button variant="text" onClick={() => setModal(null)}>取消</Button>
            <Button variant="filled" className="agent-modal-primary"
              disabled={!teamTitle.trim()} onClick={() => { void submitTeamForm(); }}>
              创建群聊
            </Button>
          </>
        )}
      >
        <form className="agent-modal-form" onSubmit={(e) => { void submitTeamForm(e); }}>
          <div className="agent-modal-field">
            <label htmlFor="team-title">群聊名称</label>
            <TextField id="team-title" required autoFocus value={teamTitle} placeholder="例如：新品发布冲刺群"
              onChange={(e) => setTeamTitle(e.target.value)} />
          </div>

          <div className="agent-modal-grid">
            <div className="agent-modal-field">
              <label htmlFor="team-leader">总控 (Leader)</label>
              <CapsuleSelect id="team-leader" className="agent-modal-select" variant="compact"
                selectedLabel={selectedLeader?.name ?? "选择总控"}
                value={teamLeaderId}
                onChange={(e) => setTeamLeaderId(e.target.value)}>
                {(bundle?.agents ?? []).map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </CapsuleSelect>
            </div>
            <div className="agent-modal-field">
              <label htmlFor="team-reviewer">默认审校 (Reviewer)</label>
              <CapsuleSelect id="team-reviewer" className="agent-modal-select" variant="compact"
                selectedLabel={selectedReviewer?.name ?? "无审校"}
                value={teamReviewerId}
                onChange={(e) => setTeamReviewerId(e.target.value)}>
                <option value="">无审校</option>
                {(bundle?.agents ?? []).map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </CapsuleSelect>
            </div>
          </div>

          <div className="agent-modal-field">
            <span className="agent-modal-field-label">执行成员 (Workers)</span>
            <div className="agent-modal-chips">
              {(bundle?.agents ?? []).map((a) => {
                const selected = teamWorkerIds.includes(a.id);
                return (
                  <Button key={a.id} variant={selected ? "filled" : "capsule"} size="small"
                    aria-pressed={selected}
                    onClick={() => setTeamWorkerIds((prev) => selected ? prev.filter((x) => x !== a.id) : [...prev, a.id])}>
                    {a.name}
                  </Button>
                );
              })}
            </div>
          </div>

          <div className="agent-modal-grid">
            <div className="agent-modal-field">
              <label htmlFor="team-cwd">共享工作目录（可选）</label>
              <TextField id="team-cwd" value={teamCwd} placeholder="/path/to/project"
                onChange={(e) => setTeamCwd(e.target.value)} />
            </div>
            <div className="agent-modal-field">
              <label htmlFor="team-rounds">最大自动打回轮数</label>
              <TextField id="team-rounds" type="number" min={1} max={10} value={teamMaxReviews}
                onChange={(e) => setTeamMaxReviews(Number(e.target.value) || 3)} />
            </div>
          </div>
        </form>
      </Modal>}

      {modal === "task" && <Modal
        open
        className="agent-form-modal"
        title="新建频道任务"
        description="派发给指定专职智能体后台执行，可选填前置依赖形成 DAG 流水线。"
        onCancel={() => setModal(null)}
        actions={(
          <>
            <Button variant="text" onClick={() => setModal(null)}>取消</Button>
            <Button variant="filled" className="agent-modal-primary"
              disabled={!taskTitle.trim() || !taskText.trim()}
              onClick={() => { void submitTaskForm(); }}>
              创建并入队
            </Button>
          </>
        )}
      >
        <form className="agent-modal-form" onSubmit={(e) => { void submitTaskForm(e); }}>
          <div className="agent-modal-field">
            <label htmlFor="task-title">任务标题</label>
            <TextField id="task-title" required autoFocus value={taskTitle} placeholder="例如：生成产品演示 PPT 大纲"
              onChange={(e) => setTaskTitle(e.target.value)} />
          </div>

          <div className="agent-modal-field">
            <label htmlFor="task-text">任务要求</label>
            <textarea id="task-text" className="keyline-input agent-modal-textarea" required rows={4}
              value={taskText} placeholder="说明交付物、验收标准与参考文件…"
              onChange={(e) => setTaskText(e.target.value)} />
          </div>

          <div className="agent-modal-grid">
            <div className="agent-modal-field">
              <label htmlFor="task-assignee">指派智能体</label>
              <CapsuleSelect id="task-assignee" className="agent-modal-select" variant="compact"
                selectedLabel={selectedTaskAssignee?.name ?? "默认频道主智能体"}
                value={taskAssigneeId}
                onChange={(e) => setTaskAssigneeId(e.target.value)}>
                <option value="">默认频道主智能体</option>
                {(bundle?.agents ?? []).map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </CapsuleSelect>
            </div>
            <div className="agent-modal-field">
              <label htmlFor="task-dep">前置依赖（可选）</label>
              <CapsuleSelect id="task-dep" className="agent-modal-select" variant="compact"
                selectedLabel={selectedDepTask?.title ?? "无前置依赖"}
                value={taskDepId}
                onChange={(e) => setTaskDepId(e.target.value)}>
                <option value="">无前置依赖</option>
                {(bundle?.snapshot.tasks ?? []).map((t) => (
                  <option key={t.id} value={t.id}>{t.title}</option>
                ))}
              </CapsuleSelect>
            </div>
          </div>
        </form>
      </Modal>}
    </>
  );

  if (embedded) {
    return (
      <main className="launcher agent-view agent-multi-view" onKeyDown={handleShellKeyDown}>
        <ExtensionViewHeader title={currentChannel?.title ?? "Agent"} onBack={onBack ?? (() => {})}>
          <div className="agent-header-actions">
            <Tooltip content={railOpen ? "收起侧边栏" : "展开侧边栏"} renderAnchor={(props) => (
              <Button {...props} variant="text" aria-label="侧边栏" aria-pressed={railOpen} onClick={toggleRail}>
                <SidebarIcon />频道
              </Button>
            )} />
            <Tooltip content="在独立大窗打开工作台" renderAnchor={(props) => (
              <Button {...props} variant="text" aria-label="大窗工作台" onClick={() => { void popOutWindow(); }}>
                <PopOutIcon />独立窗口
              </Button>
            )} />
            <Button variant="text"
              onClick={() => { void invoke("show_settings", { page: "agent" }).catch((f) => setError(errorText(f))); }}>
              设置
            </Button>
            <Tooltip content={workbenchOpen ? "收起工作台" : "展开工作台"} renderAnchor={(props) => (
              <Button {...props} className="agent-workbench-toggle" variant="text"
                aria-label="工作台" aria-expanded={workbenchOpen} aria-controls={workbenchId}
                onClick={() => setWorkbenchOpen(!workbenchOpen, true)}>
                <WorkbenchIcon />工作台
                {pendingCount > 0 && <span className="agent-wb-approval-count">{pendingCount}</span>}
              </Button>
            )} />
          </div>
        </ExtensionViewHeader>
        {chatAndWorkbench}
        {modals}
      </main>
    );
  }

  return (
    <div className="agent-standalone-shell agent-view agent-multi-view" onKeyDown={handleShellKeyDown}>
      <aside className="agent-standalone-sidebar" aria-label="频道与智能体">
        <div className="agent-standalone-drag" data-tauri-drag-region />
        {channelListContent}
      </aside>
      <section className="agent-standalone-main">
        <header className="agent-standalone-header" data-tauri-drag-region>
          <div className="agent-standalone-heading" data-tauri-drag-region>
            <h1 data-tauri-drag-region>{currentChannel?.title ?? "Agent 工作台"}</h1>
            <span className="agent-standalone-meta" data-tauri-drag-region>
              {currentChannel?.kind === "team"
                ? `${currentChannel.members?.length ?? 1} 位协作角色`
                : (primaryProvider?.name ?? "Keyline API")}
            </span>
          </div>
          <div className="agent-header-actions">
            <Button variant="text" aria-pressed={pinnedTop} onClick={() => { void toggleAlwaysOnTop(); }}>
              {pinnedTop ? "取消置顶" : "置顶"}
            </Button>
            <Button variant="text"
              onClick={() => { void invoke("show_settings", { page: "agent" }).catch((f) => setError(errorText(f))); }}>
              设置
            </Button>
            <Tooltip content={layout.open ? "收起工作台" : "展开工作台"} renderAnchor={(props) => (
              <Button {...props} className="agent-workbench-toggle" variant="text"
                aria-label="工作台" aria-expanded={layout.open} aria-controls={workbenchId}
                onClick={() => layout.show(!layout.open, true)}>
                <WorkbenchIcon />工作台
                {pendingCount > 0 && <span className="agent-wb-approval-count">{pendingCount}</span>}
              </Button>
            )} />
          </div>
        </header>
        {chatAndWorkbench}
      </section>
      {modals}
    </div>
  );
}
