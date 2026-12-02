import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type FormEvent,
} from "react";
import {
  Button, CapsuleSelect, Modal, SelectionList, SelectionListGroup, SelectionListItem, TextField, Tooltip,
} from "../../packages/ui/index.js";
import type {
  ActivityFeedItem, AgentContextResource, AgentMemoryMode, AgentProfile, ApprovalRequest, Artifact,
  BackgroundTask, Channel, ExtensionHandoff, GoalRecord, GoalStatus, LightBrainConfig, MailboxMessage,
  Run, RuntimeProviderRecord, Snapshot, TaskReview, TaskSchedule, WorkspacePolicy,
} from "../../packages/agent/protocol.ts";
import { RESOURCE_LABELS } from "../shared/agent-context-routing";
import { emptyAgentDraft, type AgentDraft, type AgentDraftAttachment } from "./agent-draft";
import { AgentArtifactCard, AgentArtifactPreview } from "./AgentArtifactPreview";
import { AgentComposer, MAX_ATTACHMENT_BYTES, type DraftUpdate } from "./AgentComposer";
import { AgentGlyph } from "./AgentGlyph";
import { AgentLoading } from "./AgentLoading";
import { AgentMarkdown } from "./AgentMarkdown";
import { AgentRunError } from "./AgentRunError";
import {
  CapabilitiesView, DashboardView, GoalsTasksView, SettingsView, TeamOrgView,
  type CapabilityItem, type CliLogEntry, type SettingsPageId,
} from "./PaperclipViews";
import "./agent-workspace.css";
import "./paperclip-desk.css";

export type DeskSection = "dashboard" | "tasks" | "chat" | "team" | "capabilities" | "settings";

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
  goals?: GoalRecord[];
  allTasks?: BackgroundTask[];
  schedules?: TaskSchedule[];
  activity?: ActivityFeedItem[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  snapshot: Snapshot;
}

interface WorkspaceOpenTarget {
  section?: DeskSection;
  settingsPage?: SettingsPageId;
  channelId?: string;
  agentId?: string;
  taskId?: string;
  draftText?: string;
  sendImmediately?: boolean;
  attachments?: { id: string; name: string; type?: string; contextId?: string; base64?: string }[];
}

interface ExtensionInventoryRow {
  id: string;
  title: string;
  enabled: boolean;
  iconDataUrl?: string;
}

const DEFAULT_CHANNEL = "channel:general";
const LAST_CHANNEL_KEY = "keyline.agent.lastChannelId";
const LAST_SECTION_KEY = "keyline.paperclip.section";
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

const ALL_RESOURCES: AgentContextResource[] = ["code", "text", "image", "file", "url"];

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

function readStoredSection(): DeskSection {
  try {
    const raw = localStorage.getItem(LAST_SECTION_KEY);
    if (
      raw === "dashboard" || raw === "tasks" || raw === "chat"
      || raw === "team" || raw === "capabilities" || raw === "settings"
    ) return raw;
  } catch { /* ignore */ }
  return "dashboard";
}

function NavIcon({ kind }: { kind: Exclude<DeskSection, "settings"> }) {
  switch (kind) {
    case "dashboard":
      return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round"><rect x="2" y="2" width="5" height="5" rx="1.2" /><rect x="9" y="2" width="5" height="5" rx="1.2" /><rect x="2" y="9" width="5" height="5" rx="1.2" /><rect x="9" y="9" width="5" height="5" rx="1.2" /></svg>;
    case "tasks":
      return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 4.2h11M2.5 8h11M2.5 11.8h7.5" /></svg>;
    case "chat":
      return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round"><path d="M2.5 3.5h11a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H6.2L3 13.8v-2.1h-.5a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" /></svg>;
    case "team":
      return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round"><circle cx="8" cy="4.2" r="2" /><circle cx="3.8" cy="11.8" r="1.7" /><circle cx="12.2" cy="11.8" r="1.7" /><path d="M8 6.2v2.2m0 0H3.8v1.6m4.2-1.6h4.2v1.6" /></svg>;
    case "capabilities":
      return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round"><path d="M6 2.5v3m4-3v3M4 5.5h8v2.2a4 4 0 0 1-8 0V5.5ZM8 11.7v2.3" /></svg>;
  }
}

export function AgentWorkspaceWindow({
  initialChannelId,
  initialAgentId,
  draft: controlledDraft,
  onDraftChange,
}: AgentWorkspaceProps = {}) {
  const [section, setSectionState] = useState<DeskSection>(() => (initialChannelId || initialAgentId ? "chat" : readStoredSection()));
  const [settingsPage, setSettingsPage] = useState<SettingsPageId>("shortcuts");
  const quickInputRef = useRef<HTMLInputElement | null>(null);
  const [bundle, setBundle] = useState<WorkspaceBundle | null>(null);
  const [capabilities, setCapabilities] = useState<CapabilityItem[]>([]);
  const [channelId, setChannelIdState] = useState<string>(() => initialChannelId || readStoredChannel());
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [pinnedTop, setPinnedTop] = useState(false);
  const [localDraft, setLocalDraft] = useState<AgentDraft>(emptyAgentDraft);
  const activeDraft = controlledDraft ?? localDraft;
  const updateDraft: DraftUpdate = useCallback((next) => {
    if (onDraftChange) onDraftChange(next);
    else setLocalDraft(next);
  }, [onDraftChange]);

  const setSection = useCallback((next: DeskSection) => {
    setSectionState(next);
    try { localStorage.setItem(LAST_SECTION_KEY, next); } catch { /* ignore */ }
  }, []);

  const setChannelId = useCallback((id: string) => {
    setChannelIdState(id);
    try { localStorage.setItem(LAST_CHANNEL_KEY, id); } catch { /* ignore */ }
  }, []);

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
  const [chatPreviewArtifact, setChatPreviewArtifact] = useState<Artifact | null>(null);
  const [modal, setModal] = useState<"agent" | "team" | "task" | "goal" | "schedule" | null>(null);

  // Agent form state
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [agentName, setAgentName] = useState("");
  const [agentSlug, setAgentSlug] = useState("");
  const [agentRoleTitle, setAgentRoleTitle] = useState("");
  const [agentReportsTo, setAgentReportsTo] = useState("");
  const [agentDesc, setAgentDesc] = useState("");
  const [agentProviderId, setAgentProviderId] = useState("builtin-api");
  const [agentCwd, setAgentCwd] = useState("");
  const [agentPolicy, setAgentPolicy] = useState<WorkspacePolicy>("isolated_dir");
  const [agentMemoryMode, setAgentMemoryMode] = useState<AgentMemoryMode>("read_global_write_private");
  const [agentPrompt, setAgentPrompt] = useState("");
  const [ruleEnabled, setRuleEnabled] = useState(true);
  const [ruleResources, setRuleResources] = useState<AgentContextResource[]>(["text"]);
  const [ruleExtensions, setRuleExtensions] = useState("");
  const [ruleKeywords, setRuleKeywords] = useState("");
  const [ruleActionLabel, setRuleActionLabel] = useState("");
  const [rulePromptTemplate, setRulePromptTemplate] = useState("");

  // Team form state
  const [teamTitle, setTeamTitle] = useState("");
  const [teamCwd, setTeamCwd] = useState("");
  const [teamLeaderId, setTeamLeaderId] = useState("agent:coordinator");
  const [teamWorkerIds, setTeamWorkerIds] = useState<string[]>(["agent:coder", "agent:ppt"]);
  const [teamReviewerId, setTeamReviewerId] = useState<string>("agent:reviewer");
  const [teamMaxReviews, setTeamMaxReviews] = useState(3);

  // Task form state
  const [taskTitle, setTaskTitle] = useState("");
  const [taskText, setTaskText] = useState("");
  const [taskAssigneeId, setTaskAssigneeId] = useState("");
  const [taskReviewerId, setTaskReviewerId] = useState("");
  const [taskGoalId, setTaskGoalId] = useState("");
  const [taskDepId, setTaskDepId] = useState("");

  // Goal form state
  const [editingGoalId, setEditingGoalId] = useState<string | null>(null);
  const [goalTitle, setGoalTitle] = useState("");
  const [goalDesc, setGoalDesc] = useState("");
  const [goalStatus, setGoalStatus] = useState<GoalStatus>("active");
  const [goalOwnerId, setGoalOwnerId] = useState("agent:coordinator");

  // Schedule form state
  const [schedTitle, setSchedTitle] = useState("");
  const [schedText, setSchedText] = useState("");
  const [schedCadence, setSchedCadence] = useState<"once" | "daily" | "weekly">("daily");
  const [schedAgentId, setSchedAgentId] = useState("agent:general");

  const [pendingTarget, setPendingTarget] = useState<WorkspaceOpenTarget | null>(null);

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

  const loadCapabilities = useCallback(async () => {
    try {
      const list = await invoke<ExtensionInventoryRow[]>("extension_inventory");
      if (Array.isArray(list)) {
        setCapabilities(list.map((item) => ({
          id: item.id,
          title: item.title,
          enabled: item.enabled,
          iconDataUrl: item.iconDataUrl,
        })));
      }
    } catch { /* non-fatal */ }
  }, []);

  useEffect(() => {
    void loadBundle(channelId);
  }, [channelId, loadBundle]);

  useEffect(() => {
    void loadCapabilities();
    const unlisten = listen("keyline-extensions-changed", () => { void loadCapabilities(); });
    return () => { void unlisten.then((fn) => fn(), () => {}); };
  }, [loadCapabilities]);

  useEffect(() => {
    let mounted = true;
    const receive = (target: WorkspaceOpenTarget | null) => {
      if (!target || !mounted) return;
      setPendingTarget(target);
    };
    void invoke<WorkspaceOpenTarget | null>("agent_workspace_take_target").then(receive).catch(() => {});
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
      listen<WorkspaceOpenTarget>("agent-workspace-open", (event) => receive(event.payload)),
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
  }, [channelId, loadBundle]);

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

  const artifactsByTask = useMemo(() => {
    const map: Record<string, Artifact[]> = {};
    for (const task of bundle?.allTasks ?? []) {
      if (task.result?.artifacts?.length) map[task.id] = task.result.artifacts;
    }
    return map;
  }, [bundle?.allTasks]);

  const openExternalLink = useCallback((url: string) => {
    void invoke("agent_open_link", { url }).catch((failure) => setError(errorText(failure)));
  }, []);

  const ensureDirectChannel = useCallback(async (agent: AgentProfile): Promise<string> => {
    const existing = bundle?.channels.find((c) => c.kind === "direct" && c.primaryAgentId === agent.id);
    if (existing) {
      setChannelId(existing.id);
      return existing.id;
    }
    const created = await workspaceRpc<Channel>("channel_create", {
      kind: "direct",
      title: agent.name,
      description: agent.description,
      primaryAgentId: agent.id,
      defaultCwd: agent.defaultCwd,
    });
    setChannelId(created.id);
    await loadBundle(created.id);
    return created.id;
  }, [bundle?.channels, loadBundle, setChannelId]);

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
      return false;
    } finally {
      setSending(false);
    }
  }, [loadBundle]);

  // Process incoming handoff target from ContextPanel / Quick Dispatch Bar
  useEffect(() => {
    if (!pendingTarget || !bundle) return;
    const target = pendingTarget;
    setPendingTarget(null);
    void (async () => {
      if (target.taskId) {
        setSelectedTaskId(target.taskId);
        setSection("tasks");
        return;
      }
      if (target.settingsPage) {
        setSettingsPage(target.settingsPage);
        setSection("settings");
        return;
      }
      if (target.section) {
        setSection(target.section);
        if (target.section === "settings") return;
      }
      let resolvedChannelId = target.channelId;
      if (!resolvedChannelId && target.agentId) {
        const ag = bundle.agents.find((a) => a.id === target.agentId);
        if (ag) resolvedChannelId = await ensureDirectChannel(ag);
      }
      if (resolvedChannelId) setChannelId(resolvedChannelId);

      const incomingAttachments: AgentDraftAttachment[] = (target.attachments ?? []).map((att) => {
        if (att.base64) {
          const bin = atob(att.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const mime = att.type || "application/octet-stream";
          return {
            id: att.id,
            name: att.name,
            type: mime,
            file: new File([bytes], att.name, { type: mime }),
          };
        }
        return {
          id: att.id,
          name: att.name,
          type: att.type || "application/octet-stream",
          ...(att.contextId ? { contextId: att.contextId } : {}),
        };
      });
      const draftText = target.draftText ?? "";
      if (target.sendImmediately && (draftText.trim() || incomingAttachments.length > 0)) {
        setSection("chat");
        await sendPayload(
          { requestId: crypto.randomUUID(), text: draftText, attachments: incomingAttachments },
          resolvedChannelId ?? channelId,
        );
      } else if (draftText.trim() || incomingAttachments.length > 0) {
        setSection("chat");
        updateDraft((prev) => ({
          requestId: prev.requestId || crypto.randomUUID(),
          text: prev.text.trim() ? `${prev.text.trimEnd()}\n\n${draftText}` : draftText,
          attachments: [...prev.attachments, ...incomingAttachments],
        }));
      }
    })();
  }, [pendingTarget, bundle, channelId, ensureDirectChannel, sendPayload, setChannelId, setSection, updateDraft]);

  useEffect(() => {
    if (!bundle || autoDiscoveredRef.current) return;
    autoDiscoveredRef.current = true;
    if (!bundle.providers.some((p) => p.kind !== "builtin_api")) {
      void workspaceRpc<RuntimeProviderRecord[]>("runtime_discover").then(() => loadBundle()).catch(() => {});
    }
  }, [bundle, loadBundle]);

  useLayoutEffect(() => {
    if (section === "chat") composerRef.current?.focus({ preventScroll: true });
  }, [section, channelId]);

  useLayoutEffect(() => {
    const area = historyRef.current;
    if (!area) return;
    if (pinnedToBottom.current) area.scrollTop = area.scrollHeight;
  }, [bundle?.snapshot.runs, bundle?.snapshot.messages, channelId, section]);

  const handleComposerSubmit = async (submission: AgentDraft) => {
    if (sending || !currentChannel) return;
    const ok = await sendPayload(submission, currentChannel.id);
    if (ok) updateDraft((current) => (current === submission ? emptyAgentDraft() : current));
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
    try {
      const providers = await workspaceRpc<RuntimeProviderRecord[]>("runtime_discover");
      await loadBundle();
      const localFound = providers.filter((p) => p.kind !== "builtin_api" && p.available);
      if (localFound.length > 0) {
        const names = localFound.map((p) => (p.detectedVersion ? `${p.name} (${p.detectedVersion})` : p.name)).join("、");
        setCliFeedback({ tone: "success", text: `已探测到 ${localFound.length} 个本地执行引擎：${names}` });
      } else {
        setCliFeedback({ tone: "error", text: "未在 PATH 中检测到已知本地 CLI，可在系统设置中添加自定义执行器。" });
      }
    } catch (failure) {
      setCliFeedback({ tone: "error", text: errorText(failure) });
    } finally {
      setProbing(false);
    }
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

  // --- Modal Openers ---

  const openCreateAgentModal = (provider?: RuntimeProviderRecord) => {
    setEditingAgentId(null);
    setAgentName(provider ? provider.name.replace(/\s*CLI$/i, " 专员") : "");
    setAgentSlug(provider
      ? ((provider.preset || provider.id.replace(/^rt:/, "") || "agent").toLowerCase().replace(/[^a-z0-9_-]/g, "") || "agent")
      : "");
    setAgentRoleTitle("");
    setAgentReportsTo("agent:coordinator");
    setAgentDesc("");
    setAgentProviderId(provider?.id ?? "builtin-api");
    setAgentCwd("");
    setAgentPolicy("isolated_dir");
    setAgentMemoryMode("read_global_write_private");
    setAgentPrompt("");
    setRuleEnabled(true);
    setRuleResources(["text", "file"]);
    setRuleExtensions("");
    setRuleKeywords("");
    setRuleActionLabel("");
    setRulePromptTemplate("");
    setModal("agent");
  };

  const openEditAgentModal = (agent: AgentProfile) => {
    setEditingAgentId(agent.id);
    setAgentName(agent.name);
    setAgentSlug(agent.slug);
    setAgentRoleTitle(agent.roleTitle ?? "");
    setAgentReportsTo(agent.reportsToAgentId ?? "");
    setAgentDesc(agent.description);
    setAgentProviderId(agent.runtimeProviderId);
    setAgentCwd(agent.defaultCwd ?? "");
    setAgentPolicy(agent.workspacePolicy === "git_worktree" ? "isolated_dir" : agent.workspacePolicy);
    setAgentMemoryMode(agent.memoryMode);
    setAgentPrompt(agent.systemPrompt);
    setRuleEnabled(agent.contextRules?.enabled !== false);
    setRuleResources(agent.contextRules?.resources ?? ["text"]);
    setRuleExtensions((agent.contextRules?.extensions ?? []).join(", "));
    setRuleKeywords((agent.contextRules?.keywords ?? []).join(", "));
    setRuleActionLabel(agent.contextRules?.actionLabel ?? "");
    setRulePromptTemplate(agent.contextRules?.promptTemplate ?? "");
    setModal("agent");
  };

  const openNewGoalModal = (existing?: GoalRecord) => {
    setEditingGoalId(existing?.id ?? null);
    setGoalTitle(existing?.title ?? "");
    setGoalDesc(existing?.description ?? "");
    setGoalStatus(existing?.status ?? "active");
    setGoalOwnerId(existing?.ownerAgentId ?? "agent:coordinator");
    setModal("goal");
  };

  const openNewTaskModal = (assigneeId?: string, goalId?: string) => {
    setTaskTitle("");
    setTaskText("");
    setTaskAssigneeId(assigneeId ?? "");
    setTaskReviewerId("");
    setTaskGoalId(goalId ?? "");
    setTaskDepId("");
    setModal("task");
  };

  const openNewScheduleModal = () => {
    setSchedTitle("");
    setSchedText("");
    setSchedCadence("daily");
    setSchedAgentId("agent:general");
    setModal("schedule");
  };

  // --- Form Submissions ---

  const submitAgentForm = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!agentName.trim() || !agentSlug.trim()) return;
    const existing = editingAgentId ? agentsById.get(editingAgentId) : undefined;
    const extensionsList = ruleExtensions.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    const keywordsList = ruleKeywords.split(/[,，]+/).map((s) => s.trim()).filter(Boolean);
    try {
      await workspaceRpc<AgentProfile>("agent_upsert", {
        ...(editingAgentId ? { id: editingAgentId } : {}),
        name: agentName.trim(),
        slug: agentSlug.trim().toLowerCase(),
        roleTitle: agentRoleTitle.trim(),
        reportsToAgentId: agentReportsTo || undefined,
        description: agentDesc.trim(),
        runtimeProviderId: agentProviderId,
        defaultCwd: agentCwd.trim() || undefined,
        workspacePolicy: agentPolicy,
        memoryMode: agentMemoryMode,
        systemPrompt: agentPrompt.trim(),
        contextRules: {
          enabled: ruleEnabled,
          resources: ruleResources,
          ...(extensionsList.length ? { extensions: extensionsList } : {}),
          ...(keywordsList.length ? { keywords: keywordsList } : {}),
          ...(ruleActionLabel.trim() ? { actionLabel: ruleActionLabel.trim() } : {}),
          ...(rulePromptTemplate.trim() ? { promptTemplate: rulePromptTemplate.trim() } : {}),
        },
        ...(existing ? {
          avatar: existing.avatar,
          maxConcurrency: existing.maxConcurrency,
          runtimeOverride: existing.runtimeOverride,
          skillIds: existing.skillIds,
          extensionIds: existing.extensionIds,
          mcpPolicy: existing.mcpPolicy,
        } : {}),
      });
      setModal(null);
      setEditingAgentId(null);
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const submitTeamForm = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!teamTitle.trim()) return;
    const members: { agentId: string; role: "leader" | "worker" | "reviewer" }[] = [
      { agentId: teamLeaderId, role: "leader" },
      ...teamWorkerIds.filter((id) => id !== teamLeaderId).map((id) => ({ agentId: id, role: "worker" as const })),
      ...(teamReviewerId && teamReviewerId !== teamLeaderId && !teamWorkerIds.includes(teamReviewerId)
        ? [{ agentId: teamReviewerId, role: "reviewer" as const }] : []),
    ];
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
      setSection("chat");
      await loadBundle(created.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const submitTaskForm = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!taskTitle.trim() || !taskText.trim()) return;
    try {
      const created = await invoke<BackgroundTask>("agent_task_submit", {
        request: {
          requestId: crypto.randomUUID(),
          title: taskTitle.trim(),
          text: taskText.trim(),
          attachments: [],
          channelId: currentChannel?.id ?? DEFAULT_CHANNEL,
          ...(taskAssigneeId ? { assigneeAgentId: taskAssigneeId } : {}),
          ...(taskReviewerId ? { reviewerAgentId: taskReviewerId } : {}),
          ...(taskGoalId ? { goalId: taskGoalId } : {}),
        },
      });
      if (taskDepId) {
        await workspaceRpc("task_dependency_add", { taskId: created.id, dependsOnTaskId: taskDepId });
      }
      setModal(null);
      setSelectedTaskId(created.id);
      setSection("tasks");
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const submitGoalForm = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!goalTitle.trim()) return;
    try {
      await workspaceRpc<GoalRecord>("goal_upsert", {
        ...(editingGoalId ? { id: editingGoalId } : {}),
        title: goalTitle.trim(),
        description: goalDesc.trim(),
        status: goalStatus,
        ...(goalOwnerId ? { ownerAgentId: goalOwnerId } : {}),
      });
      setModal(null);
      setEditingGoalId(null);
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const submitScheduleForm = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!schedTitle.trim() || !schedText.trim()) return;
    try {
      const startsAt = Date.now() + 60 * 60 * 1000;
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
      await invoke("agent_schedule_create", {
        request: {
          requestId: crypto.randomUUID(),
          title: schedTitle.trim(),
          text: schedText.trim(),
          startsAt,
          timeZone,
          cadence: schedCadence,
          targetAgentId: schedAgentId,
          channelId: currentChannel?.id ?? DEFAULT_CHANNEL,
        },
      });
      setModal(null);
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  // --- Capability Actions ---

  const handleToggleCapability = async (id: string, enabled: boolean) => {
    try {
      await invoke("set_extension_enabled", { id, enabled });
      await loadCapabilities();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleToggleAgentCapability = async (agent: AgentProfile, extId: string, grant: boolean) => {
    const allIds = capabilities.map((c) => c.id);
    const currentSet = new Set(agent.extensionIds.includes("*") ? allIds : agent.extensionIds);
    if (grant) currentSet.add(extId);
    else currentSet.delete(extId);
    try {
      await workspaceRpc("agent_set_extensions", { agentId: agent.id, extensionIds: [...currentSet] });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleImportCapability = async () => {
    try {
      await invoke("import_extension");
      await loadCapabilities();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const teamChannels = useMemo(() => (bundle?.channels ?? []).filter((c) => c.kind === "team"), [bundle]);
  const pendingCount = bundle?.approvals.length ?? 0;
  const activeTaskCount = useMemo(
    () => (bundle?.allTasks ?? []).filter((t) => t.status === "running" || t.status === "queued").length,
    [bundle?.allTasks],
  );
  const hasRuns = Boolean(bundle?.snapshot.runs.length);
  const canRestart = Boolean(currentChannel && hasRuns && !sending && !restarting && !runningRun);

  const selectedProvider = (bundle?.providers ?? []).find((p) => p.id === agentProviderId);
  const selectedTaskAssignee = (bundle?.agents ?? []).find((a) => a.id === taskAssigneeId);
  const selectedTaskReviewer = (bundle?.agents ?? []).find((a) => a.id === taskReviewerId);
  const selectedTaskGoal = (bundle?.goals ?? []).find((g) => g.id === taskGoalId);
  const selectedTaskDep = (bundle?.allTasks ?? []).find((t) => t.id === taskDepId);
  const selectedLeader = (bundle?.agents ?? []).find((a) => a.id === teamLeaderId);
  const selectedReviewer = (bundle?.agents ?? []).find((a) => a.id === teamReviewerId);
  const selectedGoalOwner = (bundle?.agents ?? []).find((a) => a.id === goalOwnerId);
  const selectedReportsTo = (bundle?.agents ?? []).find((a) => a.id === agentReportsTo);
  const selectedSchedAgent = (bundle?.agents ?? []).find((a) => a.id === schedAgentId);

  useEffect(() => {
    const mac = navigator.platform.toLowerCase().includes("mac");
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || modal) return;
      const mod = mac ? event.metaKey : event.ctrlKey;
      if (!mod || event.altKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      if (key === ",") {
        event.preventDefault();
        setSection("settings");
      } else if (key === "1") {
        event.preventDefault();
        setSection("dashboard");
      } else if (key === "2") {
        event.preventDefault();
        setSection("tasks");
      } else if (key === "3") {
        event.preventDefault();
        setSection("chat");
      } else if (key === "4") {
        event.preventDefault();
        setSection("team");
      } else if (key === "5") {
        event.preventDefault();
        setSection("capabilities");
      } else if (key === "k") {
        event.preventDefault();
        setSection("dashboard");
        requestAnimationFrame(() => quickInputRef.current?.focus());
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modal, setSection]);

  const totalRunning = bundle?.activeRunCounts.total ?? 0;
  const macShortcut = navigator.platform.toLowerCase().includes("mac") ? "⌘" : "Ctrl+";

  return (
    <div className="pp-desk">
      <div className="pp-title-drag" data-tauri-drag-region aria-hidden="true" />
      {/* Left Floating Native Liquid Glass Sidebar */}
      <div className="pp-sidebar-slot">
        <aside className="pp-sidebar" aria-label="Keyline 指挥台导航">
          <div className="pp-brand">
            <div className="pp-brand-left">
              <AgentGlyph size={15} />
              <span className="pp-brand-name">Keyline</span>
            </div>
            <span className="pp-brand-status">
              <span className="pp-dot" data-state={totalRunning > 0 ? "busy" : "ready"} />
              {totalRunning > 0 ? `${totalRunning} 运行` : "就绪"}
            </span>
          </div>

          <nav className="pp-nav">
            <button type="button" className="pp-nav-item"
              title={`总览 (${macShortcut}1)`}
              aria-current={section === "dashboard" ? "page" : undefined}
              onClick={() => setSection("dashboard")}>
              <NavIcon kind="dashboard" />
              <span className="pp-nav-label">总览</span>
              {pendingCount > 0 && <span className="pp-nav-count" data-tone="warn">{pendingCount}</span>}
            </button>

            <button type="button" className="pp-nav-item"
              title={`目标与任务 (${macShortcut}2)`}
              aria-current={section === "tasks" ? "page" : undefined}
              onClick={() => setSection("tasks")}>
              <NavIcon kind="tasks" />
              <span className="pp-nav-label">目标与任务</span>
              {activeTaskCount > 0 && <span className="pp-nav-count" data-tone="accent">{activeTaskCount}</span>}
            </button>

            <button type="button" className="pp-nav-item"
              title={`对话 (${macShortcut}3)`}
              aria-current={section === "chat" ? "page" : undefined}
              onClick={() => setSection("chat")}>
              <NavIcon kind="chat" />
              <span className="pp-nav-label">对话</span>
            </button>

            <button type="button" className="pp-nav-item"
              title={`团队架构 (${macShortcut}4)`}
              aria-current={section === "team" ? "page" : undefined}
              onClick={() => setSection("team")}>
              <NavIcon kind="team" />
              <span className="pp-nav-label">团队架构</span>
              {bundle && <span className="pp-nav-count">{bundle.agents.length}</span>}
            </button>

            <button type="button" className="pp-nav-item"
              title={`能力连接器 (${macShortcut}5)`}
              aria-current={section === "capabilities" ? "page" : undefined}
              onClick={() => setSection("capabilities")}>
              <NavIcon kind="capabilities" />
              <span className="pp-nav-label">能力连接器</span>
            </button>
          </nav>

          <div className="pp-sidebar-foot">
            <button type="button" className="pp-foot-btn" aria-pressed={pinnedTop}
              onClick={() => { void toggleAlwaysOnTop(); }}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M5.2 2.5h5.6l-.8 4 2 2v1.2H4V8.5l2-2-.8-4ZM8 9.7v3.8" />
              </svg>
              <span>{pinnedTop ? "已置顶窗口" : "窗口置顶"}</span>
            </button>
            <button type="button" className="pp-foot-btn"
              title={`系统设置 (${macShortcut},)`}
              aria-current={section === "settings" ? "page" : undefined}
              onClick={() => setSection("settings")}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="8" cy="8" r="2.2" />
                <path d="M8 2.2v1.5m0 8.6v1.5M2.2 8h1.5m8.6 0h1.5M3.9 3.9l1.1 1.1m6 6 1.1 1.1M12.1 3.9 11 5m-6 6-1.1 1.1" />
              </svg>
              <span>系统设置</span>
              <span className="pp-foot-shortcut">{macShortcut},</span>
            </button>
          </div>
        </aside>
      </div>

      {/* Main Content Stage */}
      <main className="pp-main">
        {section === "dashboard" && (
          <DashboardView
            goals={bundle?.goals ?? []}
            tasks={bundle?.allTasks ?? []}
            agents={bundle?.agents ?? []}
            providers={bundle?.providers ?? []}
            approvals={bundle?.approvals ?? []}
            activity={bundle?.activity ?? []}
            activeRunCounts={bundle?.activeRunCounts ?? { total: 0, byAgent: {} }}
            probing={probing}
            quickInputRef={quickInputRef}
            onDiscoverCli={() => { void handleDiscoverCli(); }}
            onQuickDispatch={async (rawText) => {
              const leading = rawText.match(/^@([a-z0-9_-]{1,32})\s+([\s\S]*)$/i);
              const matched = leading
                ? (bundle?.agents ?? []).find((a) => a.slug.toLowerCase() === leading[1]!.toLowerCase())
                : undefined;
              const body = matched ? (leading?.[2] ?? "").trim() || rawText : rawText;
              const assigneeId = matched?.id ?? "agent:general";
              const created = await invoke<{ id: string }>("agent_task_submit", {
                request: {
                  requestId: crypto.randomUUID(),
                  title: body.slice(0, 48),
                  text: body,
                  attachments: [],
                  assigneeAgentId: assigneeId,
                },
              });
              await loadBundle();
              if (created?.id) setSelectedTaskId(created.id);
            }}
            onResolveApproval={(id, status) => { void resolveApproval(id, status); }}
            onOpenNewGoal={() => openNewGoalModal()}
            onOpenNewTask={(assigneeId, goalId) => openNewTaskModal(assigneeId, goalId)}
            onOpenAgentChat={(agentId) => {
              const ag = agentsById.get(agentId);
              if (ag) {
                void ensureDirectChannel(ag).then(() => setSection("chat"));
              }
            }}
            onInspectTask={(taskId) => {
              setSelectedTaskId(taskId);
              setSection("tasks");
            }}
            onNavigate={setSection}
          />
        )}

        {section === "tasks" && (
          <GoalsTasksView
            goals={bundle?.goals ?? []}
            tasks={bundle?.allTasks ?? []}
            agents={bundle?.agents ?? []}
            selectedTaskId={selectedTaskId}
            logsByRun={logsByRun}
            reviewsByTask={reviewsByTask}
            artifactsByTask={artifactsByTask}
            onSelectTask={setSelectedTaskId}
            onOpenNewGoal={() => openNewGoalModal()}
            onEditGoal={(g) => openNewGoalModal(g)}
            onToggleGoalStatus={(g) => {
              const nextStatus: GoalStatus = g.status === "completed" ? "active" : "completed";
              void workspaceRpc("goal_upsert", {
                id: g.id, title: g.title, description: g.description, status: nextStatus, ownerAgentId: g.ownerAgentId,
              }).then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onDeleteGoal={(id) => {
              void workspaceRpc("goal_delete", { id }).then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onOpenNewTask={(assigneeId, goalId) => openNewTaskModal(assigneeId, goalId)}
            onStopTask={(taskId) => {
              void invoke("agent_task_stop", { taskId }).then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onRetryTask={(taskId) => {
              void invoke("agent_task_retry", { taskId }).then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onLoadLogs={(runId) => { void loadRunLogs(runId); }}
            onLoadReviews={(taskId) => { void loadTaskReviews(taskId); }}
            onOpenLink={openExternalLink}
          />
        )}

        {section === "team" && (
          <TeamOrgView
            agents={bundle?.agents ?? []}
            providers={bundle?.providers ?? []}
            schedules={bundle?.schedules ?? []}
            activeRunCounts={bundle?.activeRunCounts ?? { total: 0, byAgent: {} }}
            probing={probing}
            cliFeedback={cliFeedback}
            onDiscoverCli={() => { void handleDiscoverCli(); }}
            onCreateAgent={(p) => openCreateAgentModal(p)}
            onEditAgent={(a) => openEditAgentModal(a)}
            onOpenAgentChat={(agentId) => {
              const ag = agentsById.get(agentId);
              if (ag) void ensureDirectChannel(ag).then(() => setSection("chat"));
            }}
            onOpenNewTask={(agentId) => openNewTaskModal(agentId)}
            onCreateSchedule={() => openNewScheduleModal()}
            onToggleSchedule={(scheduleId, enabled) => {
              void invoke("agent_schedule_set_enabled", { scheduleId, enabled })
                .then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onDeleteSchedule={(scheduleId) => {
              void invoke("agent_schedule_delete", { scheduleId })
                .then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
          />
        )}

        {section === "capabilities" && (
          <CapabilitiesView
            capabilities={capabilities}
            agents={bundle?.agents ?? []}
            onToggleEnabled={(id, enabled) => { void handleToggleCapability(id, enabled); }}
            onToggleAgentAccess={(agent, extId, grant) => { void handleToggleAgentCapability(agent, extId, grant); }}
            onImportCapability={() => { void handleImportCapability(); }}
          />
        )}

        {section === "settings" && (
          <SettingsView page={settingsPage} onChangePage={setSettingsPage} />
        )}

        {section === "chat" && (
          <div className="pp-chat-layout">
            <aside className="pp-chat-rail" aria-label="频道与成员">
              <SelectionList className="agent-channel-list" aria-label="协作群聊与智能体">
                <SelectionListGroup className="pp-rail-group">
                  <div className="pp-rail-group-head">
                    <span>协作群聊</span>
                    <Button variant="text" size="small" aria-label="新建协作群聊"
                      onClick={() => setModal("team")}>
                      +
                    </Button>
                  </div>
                  {teamChannels.length === 0 ? (
                    <div className="agent-sidebar-empty">点击 + 组建协作群聊</div>
                  ) : (
                    teamChannels.map((ch) => (
                      <SelectionListItem key={ch.id} aria-pressed={ch.id === currentChannel?.id}
                        onClick={() => setChannelId(ch.id)}>
                        <span className="agent-sidebar-dot" data-kind="team" aria-hidden="true" />
                        <span className="agent-sidebar-item-label">{ch.title}</span>
                        <span className="agent-sidebar-item-meta">{ch.members?.length ?? 1}人</span>
                      </SelectionListItem>
                    ))
                  )}
                </SelectionListGroup>

                <SelectionListGroup className="pp-rail-group">
                  <div className="pp-rail-group-head">
                    <span>专职智能体</span>
                    <Button variant="text" size="small" aria-label="新建智能体"
                      onClick={() => openCreateAgentModal()}>
                      +
                    </Button>
                  </div>
                  {(bundle?.agents ?? []).map((ag) => {
                    const directCh = bundle?.channels.find((c) => c.kind === "direct" && c.primaryAgentId === ag.id);
                    const provider = providersById.get(ag.runtimeProviderId);
                    const isSelected = Boolean(directCh && directCh.id === currentChannel?.id);
                    const busy = (bundle?.activeRunCounts.byAgent[ag.id] ?? 0) > 0;
                    const shortRuntime = provider && provider.kind !== "builtin_api"
                      ? (provider.preset?.toUpperCase() ?? "CLI")
                      : "API";
                    return (
                      <SelectionListItem key={ag.id} aria-pressed={isSelected}
                        onClick={() => { void ensureDirectChannel(ag); }}>
                        <span className="agent-sidebar-dot" data-ready={provider?.available ? "true" : "false"} aria-hidden="true" />
                        <span className="agent-sidebar-item-label">{ag.name}</span>
                        <span className="agent-sidebar-item-meta" data-active={busy || undefined}>
                          {busy ? "运行" : shortRuntime}
                        </span>
                      </SelectionListItem>
                    );
                  })}
                </SelectionListGroup>
              </SelectionList>
            </aside>

            <div className="pp-chat-main">
              <header className="pp-topbar">
                <div className="pp-topbar-copy">
                  <h2 className="pp-topbar-title">{currentChannel?.title ?? "通用助手"}</h2>
                  <p className="pp-topbar-sub">
                    {currentChannel?.kind === "team"
                      ? `协作群聊 · ${currentChannel.members?.length ?? 1} 位成员 · 支持 @slug 点名分工`
                      : `${primaryAgent?.roleTitle || primaryAgent?.description || "智能体对话"} · ${primaryProvider?.name ?? "Keyline 内置 API"}`}
                  </p>
                </div>
                <div className="pp-topbar-actions">
                  {primaryAgent && (
                    <Button variant="glass" onClick={() => openEditAgentModal(primaryAgent)}>
                      编辑角色
                    </Button>
                  )}
                  <button type="button" className="pp-btn-primary"
                    onClick={() => openNewTaskModal(primaryAgent?.id)}>
                    + 派为任务
                  </button>
                </div>
              </header>

              <div className="agent-conversation">
                <div className="agent-history" ref={historyRef} role="region" aria-label="对话记录" tabIndex={0}
                  onScroll={(event) => {
                    const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
                    pinnedToBottom.current = scrollHeight - scrollTop - clientHeight < 52;
                    setShowLatest(!pinnedToBottom.current);
                  }}>
                  <div className="agent-history-inner">
                    {!bundle && !error ? (
                      <AgentLoading label="正在连接指挥台…" />
                    ) : !hasRuns ? (
                      <div className="agent-empty">
                        <AgentGlyph size={26} />
                        <h2>{currentChannel?.title ?? "下达你的目标"}</h2>
                        <p>
                          {currentChannel?.description
                            || primaryAgent?.description
                            || "直接对话或派发任务，智能体会自动调用授权的桌面能力并沉淀产物。"}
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

                                {run.artifacts.length > 0 && (
                                  <div className="agent-artifacts">
                                    {run.artifacts.map((art) => (
                                      <AgentArtifactCard key={art.id} artifact={art}
                                        onOpenPreview={() => setChatPreviewArtifact(art)} />
                                    ))}
                                  </div>
                                )}

                                {run.runtimeKind && run.runtimeKind !== "builtin_api" && (
                                  <details className="agent-disclosure agent-run-progress"
                                    onToggle={(e) => { if (e.currentTarget.open && !logs) void loadRunLogs(run.id); }}>
                                    <summary className="agent-run-summary">
                                      <span>执行输出 ({run.runtimeKind})</span>
                                      <span className="keyline-disclosure-chevron agent-disclosure-chevron" aria-hidden="true" />
                                    </summary>
                                    {logs ? (
                                      logs.length > 0 ? (
                                        <pre className="agent-cli-log">
                                          {logs.map((l) => `[${l.stream}] ${l.line}`).join("\n")}
                                        </pre>
                                      ) : <div className="agent-wb-card-meta">暂无终端日志</div>
                                    ) : <div className="agent-wb-card-meta">正在读取日志…</div>}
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
                    aria-label="回到底部" title="回到底部" onClick={() => {
                      pinnedToBottom.current = true;
                      setShowLatest(false);
                      if (historyRef.current) historyRef.current.scrollTop = historyRef.current.scrollHeight;
                    }}>
                    ↓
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

              <AgentComposer
                composer={composerRef}
                draft={activeDraft}
                onDraftChange={updateDraft}
                label="消息"
                placeholder={currentChannel?.kind === "team"
                  ? "给协作群下达目标，或输入 @slug 点名专职智能体…"
                  : `向 ${primaryAgent?.name ?? "智能体"} 下达指令，或拖入文件 / 粘贴图片…`}
                pending={sending}
                available={Boolean(bundle && currentChannel && !sending && !runningRun && !restarting)}
                notice={error || undefined}
                showStop={Boolean(runningRun)}
                onSubmit={handleComposerSubmit}
                onOpenTask={() => setSection("tasks")}
                onOpenMessage={() => {}}
                leadingAction={(
                  <>
                    {hasRuns && (
                      <Tooltip className="agent-composer-restart" placement="up"
                        content="开启新上下文，保留历史与记忆。"
                        renderAnchor={(props) => (
                          <Button {...props} variant="text" disabled={!canRestart} aria-busy={restarting}
                            onClick={() => { void handleRestartChannel(); }}>
                            重新开始
                          </Button>
                        )} />
                    )}
                    {primaryProvider && primaryProvider.kind !== "builtin_api" && (
                      <Tooltip placement="up" content="清空本地 CLI 持久会话 ID。"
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
          </div>
        )}
      </main>

      {/* Artifact Preview Modal from Chat */}
      {chatPreviewArtifact && (
        <Modal open className="agent-form-modal" title={chatPreviewArtifact.name}
          onCancel={() => setChatPreviewArtifact(null)}
          actions={<Button variant="filled" onClick={() => setChatPreviewArtifact(null)}>关闭</Button>}>
          <AgentArtifactPreview artifact={chatPreviewArtifact} onOpenLink={openExternalLink} />
        </Modal>
      )}

      {/* Agent Create / Edit Modal (includes Org + Right-Click Resource Rules) */}
      {modal === "agent" && (
        <Modal
          open
          className="agent-form-modal"
          title={editingAgentId ? `编辑智能体 · ${agentName || agentSlug}` : "新建专职智能体"}
          description="配置角色人设、组织汇报关系、执行引擎、安全隔离与右键随境资源响应规则。"
          onCancel={() => { setModal(null); setEditingAgentId(null); }}
          actions={(
            <>
              <Button variant="text" onClick={() => { setModal(null); setEditingAgentId(null); }}>取消</Button>
              <Button variant="filled" className="agent-modal-primary"
                disabled={!agentName.trim() || !agentSlug.trim()}
                onClick={() => { void submitAgentForm(); }}>
                {editingAgentId ? "保存设定" : "保存并创建"}
              </Button>
            </>
          )}
        >
          <form className="agent-modal-form" onSubmit={(e) => { void submitAgentForm(e); }}>
            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="agent-name">显示名称</label>
                <TextField id="agent-name" required autoFocus value={agentName} placeholder="例如：研发工程师"
                  onChange={(e) => setAgentName(e.target.value)} />
              </div>
              <div className="agent-modal-field">
                <label htmlFor="agent-slug">点名短名 (@slug)</label>
                <TextField id="agent-slug" required value={agentSlug} placeholder="例如：coder"
                  onChange={(e) => setAgentSlug(e.target.value.replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase())} />
              </div>
            </div>

            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="agent-role-title">组织职位头衔</label>
                <TextField id="agent-role-title" value={agentRoleTitle} placeholder="例如：软件研发工程师"
                  onChange={(e) => setAgentRoleTitle(e.target.value)} />
              </div>
              <div className="agent-modal-field">
                <label htmlFor="agent-reports-to">汇报对象</label>
                <CapsuleSelect id="agent-reports-to" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedReportsTo ? `${selectedReportsTo.name} (@${selectedReportsTo.slug})` : "直接向你汇报（顶层）"}
                  value={agentReportsTo}
                  onChange={(e) => setAgentReportsTo(e.target.value)}>
                  <option value="">直接向你汇报（顶层）</option>
                  {(bundle?.agents ?? []).filter((a) => a.id !== editingAgentId).map((a) => (
                    <option key={a.id} value={a.id}>{a.name} (@{a.slug})</option>
                  ))}
                </CapsuleSelect>
              </div>
            </div>

            <div className="agent-modal-field">
              <label htmlFor="agent-desc">职责简介</label>
              <TextField id="agent-desc" value={agentDesc} placeholder="一句话说明这个角色专长做什么"
                onChange={(e) => setAgentDesc(e.target.value)} />
            </div>

            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="agent-provider">执行引擎</label>
                <CapsuleSelect id="agent-provider" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedProvider ? `${selectedProvider.name}${selectedProvider.available ? "" : " (未就绪)"}` : "选择执行器"}
                  value={agentProviderId}
                  onChange={(e) => setAgentProviderId(e.target.value)}>
                  {(bundle?.providers ?? []).map((p) => (
                    <option key={p.id} value={p.id}>{p.name}{p.available ? "" : " (未就绪)"}</option>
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
              <label>右键随境菜单 · 资源响应规则</label>
              <div className="pp-rule-checks">
                <label className="pp-rule-check">
                  <input className="keyline-checkbox" type="checkbox" checked={ruleEnabled} onChange={(e) => setRuleEnabled(e.target.checked)} />
                  <span>启用随境响应</span>
                </label>
                {ALL_RESOURCES.map((res) => (
                  <label key={res} className="pp-rule-check">
                    <input className="keyline-checkbox" type="checkbox" disabled={!ruleEnabled}
                      checked={ruleResources.includes(res)}
                      onChange={(e) => {
                        setRuleResources((prev) => e.target.checked
                          ? [...new Set([...prev, res])]
                          : prev.filter((x) => x !== res));
                      }} />
                    <span>{RESOURCE_LABELS[res]}</span>
                  </label>
                ))}
              </div>
            </div>

            {ruleEnabled && (
              <div className="agent-modal-grid">
                <div className="agent-modal-field">
                  <label htmlFor="rule-exts">匹配文件后缀（可选）</label>
                  <TextField id="rule-exts" value={ruleExtensions} placeholder=".ts, .rs, .py, .json"
                    onChange={(e) => setRuleExtensions(e.target.value)} />
                </div>
                <div className="agent-modal-field">
                  <label htmlFor="rule-kws">触发关键词（逗号分隔，可选）</label>
                  <TextField id="rule-kws" value={ruleKeywords} placeholder="error, 报错, bug"
                    onChange={(e) => setRuleKeywords(e.target.value)} />
                </div>
              </div>
            )}

            {ruleEnabled && (
              <div className="agent-modal-grid">
                <div className="agent-modal-field">
                  <label htmlFor="rule-action-label">随境菜单动作说明</label>
                  <TextField id="rule-action-label" value={ruleActionLabel} placeholder="例如：分析代码 / 排查报错"
                    onChange={(e) => setRuleActionLabel(e.target.value)} />
                </div>
                <div className="agent-modal-field">
                  <label htmlFor="rule-prompt">随境模板（{"{{input}}"}）</label>
                  <TextField id="rule-prompt" value={rulePromptTemplate} placeholder="请处理以下内容：\n\n{{input}}"
                    onChange={(e) => setRulePromptTemplate(e.target.value)} />
                </div>
              </div>
            )}

            <div className="agent-modal-field">
              <label htmlFor="agent-prompt">专属角色提示词</label>
              <textarea id="agent-prompt" className="keyline-input agent-modal-textarea" rows={3}
                value={agentPrompt} placeholder="定义该智能体的身份、专业边界与输出规范…"
                onChange={(e) => setAgentPrompt(e.target.value)} />
            </div>
          </form>
        </Modal>
      )}

      {/* Goal Create / Edit Modal */}
      {modal === "goal" && (
        <Modal open className="agent-form-modal"
          title={editingGoalId ? "编辑目标" : "新建高层目标"}
          description="将具体任务关联到目标，指挥台自动汇总完成进度与交付状态。"
          onCancel={() => { setModal(null); setEditingGoalId(null); }}
          actions={(
            <>
              <Button variant="text" onClick={() => { setModal(null); setEditingGoalId(null); }}>取消</Button>
              <Button variant="filled" className="agent-modal-primary" disabled={!goalTitle.trim()}
                onClick={() => { void submitGoalForm(); }}>
                {editingGoalId ? "保存修改" : "创建目标"}
              </Button>
            </>
          )}>
          <form className="agent-modal-form" onSubmit={(e) => { void submitGoalForm(e); }}>
            <div className="agent-modal-field">
              <label htmlFor="goal-title">目标标题</label>
              <TextField id="goal-title" required autoFocus value={goalTitle} placeholder="例如：Q2 产品发布准备"
                onChange={(e) => setGoalTitle(e.target.value)} />
            </div>
            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="goal-owner">负责总控 / 角色</label>
                <CapsuleSelect id="goal-owner" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedGoalOwner ? selectedGoalOwner.name : "选择负责人"}
                  value={goalOwnerId}
                  onChange={(e) => setGoalOwnerId(e.target.value)}>
                  {(bundle?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.name} (@{a.slug})</option>)}
                </CapsuleSelect>
              </div>
              <div className="agent-modal-field">
                <label htmlFor="goal-status">目标状态</label>
                <CapsuleSelect id="goal-status" className="agent-modal-select" variant="compact"
                  selectedLabel={goalStatus === "active" ? "进行中" : goalStatus === "paused" ? "已暂停" : "已完成"}
                  value={goalStatus}
                  onChange={(e) => setGoalStatus(e.target.value as GoalStatus)}>
                  <option value="active">进行中</option>
                  <option value="paused">已暂停</option>
                  <option value="completed">已完成</option>
                </CapsuleSelect>
              </div>
            </div>
            <div className="agent-modal-field">
              <label htmlFor="goal-desc">目标背景与验收标准</label>
              <textarea id="goal-desc" className="keyline-input agent-modal-textarea" rows={3}
                value={goalDesc} placeholder="清晰说明完成标志与关键约束…"
                onChange={(e) => setGoalDesc(e.target.value)} />
            </div>
          </form>
        </Modal>
      )}

      {/* Task Dispatch Modal */}
      {modal === "task" && (
        <Modal open className="agent-form-modal"
          title="派发协作任务"
          description="分配给专职智能体后台执行，可关联目标、审校角色与前置依赖。"
          onCancel={() => setModal(null)}
          actions={(
            <>
              <Button variant="text" onClick={() => setModal(null)}>取消</Button>
              <Button variant="filled" className="agent-modal-primary"
                disabled={!taskTitle.trim() || !taskText.trim()}
                onClick={() => { void submitTaskForm(); }}>
                派发任务
              </Button>
            </>
          )}>
          <form className="agent-modal-form" onSubmit={(e) => { void submitTaskForm(e); }}>
            <div className="agent-modal-field">
              <label htmlFor="task-title">任务标题</label>
              <TextField id="task-title" required autoFocus value={taskTitle} placeholder="例如：梳理竞品对比并产出 PPT 大纲"
                onChange={(e) => setTaskTitle(e.target.value)} />
            </div>
            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="task-assignee">执行智能体</label>
                <CapsuleSelect id="task-assignee" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedTaskAssignee ? `${selectedTaskAssignee.name} (@${selectedTaskAssignee.slug})` : "自动分配（通用助手）"}
                  value={taskAssigneeId}
                  onChange={(e) => setTaskAssigneeId(e.target.value)}>
                  <option value="">自动分配（通用助手）</option>
                  {(bundle?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.name} (@{a.slug})</option>)}
                </CapsuleSelect>
              </div>
              <div className="agent-modal-field">
                <label htmlFor="task-reviewer">独立审校（可选）</label>
                <CapsuleSelect id="task-reviewer" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedTaskReviewer ? selectedTaskReviewer.name : "无"}
                  value={taskReviewerId}
                  onChange={(e) => setTaskReviewerId(e.target.value)}>
                  <option value="">无</option>
                  {(bundle?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.name} (@{a.slug})</option>)}
                </CapsuleSelect>
              </div>
            </div>
            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="task-goal">关联目标（可选）</label>
                <CapsuleSelect id="task-goal" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedTaskGoal ? selectedTaskGoal.title : "无"}
                  value={taskGoalId}
                  onChange={(e) => setTaskGoalId(e.target.value)}>
                  <option value="">无</option>
                  {(bundle?.goals ?? []).map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
                </CapsuleSelect>
              </div>
              <div className="agent-modal-field">
                <label htmlFor="task-dep">前置依赖任务（可选）</label>
                <CapsuleSelect id="task-dep" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedTaskDep ? selectedTaskDep.title : "无前置依赖"}
                  value={taskDepId}
                  onChange={(e) => setTaskDepId(e.target.value)}>
                  <option value="">无前置依赖</option>
                  {(bundle?.allTasks ?? []).map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
                </CapsuleSelect>
              </div>
            </div>
            <div className="agent-modal-field">
              <label htmlFor="task-text">任务指令与验收要求</label>
              <textarea id="task-text" className="keyline-input agent-modal-textarea" rows={4}
                required value={taskText} placeholder="描述目标背景、期望交付物与验收标准…"
                onChange={(e) => setTaskText(e.target.value)} />
            </div>
          </form>
        </Modal>
      )}

      {/* Team Channel Modal */}
      {modal === "team" && (
        <Modal open className="agent-form-modal"
          title="新建协作群聊"
          description="组建多角色团队，总控自动拆解任务、分配专职执行并在交付前触发审校闭环。"
          onCancel={() => setModal(null)}
          actions={(
            <>
              <Button variant="text" onClick={() => setModal(null)}>取消</Button>
              <Button variant="filled" className="agent-modal-primary" disabled={!teamTitle.trim()}
                onClick={() => { void submitTeamForm(); }}>
                创建群聊
              </Button>
            </>
          )}>
          <form className="agent-modal-form" onSubmit={(e) => { void submitTeamForm(e); }}>
            <div className="agent-modal-field">
              <label htmlFor="team-title">群聊名称</label>
              <TextField id="team-title" required autoFocus value={teamTitle} placeholder="例如：新品发布冲刺群"
                onChange={(e) => setTeamTitle(e.target.value)} />
            </div>
            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="team-leader">总控智能体</label>
                <CapsuleSelect id="team-leader" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedLeader ? selectedLeader.name : "选择总控"}
                  value={teamLeaderId}
                  onChange={(e) => setTeamLeaderId(e.target.value)}>
                  {(bundle?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.name} (@{a.slug})</option>)}
                </CapsuleSelect>
              </div>
              <div className="agent-modal-field">
                <label htmlFor="team-reviewer">质量审校</label>
                <CapsuleSelect id="team-reviewer" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedReviewer ? selectedReviewer.name : "无独立审校"}
                  value={teamReviewerId}
                  onChange={(e) => setTeamReviewerId(e.target.value)}>
                  <option value="">无独立审校</option>
                  {(bundle?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.name} (@{a.slug})</option>)}
                </CapsuleSelect>
              </div>
            </div>
            <div className="agent-modal-field">
              <label>专职执行成员</label>
              <div className="agent-modal-chips">
                {(bundle?.agents ?? []).filter((a) => a.id !== teamLeaderId).map((a) => {
                  const selected = teamWorkerIds.includes(a.id);
                  return (
                    <Button key={a.id} variant={selected ? "filled" : "capsule"} size="small"
                      onClick={() => setTeamWorkerIds((prev) => selected ? prev.filter((id) => id !== a.id) : [...prev, a.id])}>
                      {selected ? "✓ " : ""}{a.name}
                    </Button>
                  );
                })}
              </div>
            </div>
            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="team-cwd">共享项目目录（可选）</label>
                <TextField id="team-cwd" value={teamCwd} placeholder="/path/to/project"
                  onChange={(e) => setTeamCwd(e.target.value)} />
              </div>
              <div className="agent-modal-field">
                <label htmlFor="team-rounds">最大审校轮次</label>
                <TextField id="team-rounds" type="number" min={1} max={10} value={String(teamMaxReviews)}
                  onChange={(e) => setTeamMaxReviews(Math.max(1, Math.min(10, Number(e.target.value) || 3)))} />
              </div>
            </div>
          </form>
        </Modal>
      )}

      {/* Schedule / Heartbeat Modal */}
      {modal === "schedule" && (
        <Modal open className="agent-form-modal"
          title="新建定时巡检 / 心跳值守"
          description="按周期自动唤醒指定智能体执行巡检或整理，结果沉淀到任务与活动流。"
          onCancel={() => setModal(null)}
          actions={(
            <>
              <Button variant="text" onClick={() => setModal(null)}>取消</Button>
              <Button variant="filled" className="agent-modal-primary"
                disabled={!schedTitle.trim() || !schedText.trim()}
                onClick={() => { void submitScheduleForm(); }}>
                创建巡检
              </Button>
            </>
          )}>
          <form className="agent-modal-form" onSubmit={(e) => { void submitScheduleForm(e); }}>
            <div className="agent-modal-field">
              <label htmlFor="sched-title">巡检名称</label>
              <TextField id="sched-title" required autoFocus value={schedTitle} placeholder="例如：每日代码依赖与日志巡检"
                onChange={(e) => setSchedTitle(e.target.value)} />
            </div>
            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="sched-agent">执行智能体</label>
                <CapsuleSelect id="sched-agent" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedSchedAgent ? selectedSchedAgent.name : "通用助手"}
                  value={schedAgentId}
                  onChange={(e) => setSchedAgentId(e.target.value)}>
                  {(bundle?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.name} (@{a.slug})</option>)}
                </CapsuleSelect>
              </div>
              <div className="agent-modal-field">
                <label htmlFor="sched-cadence">周期</label>
                <CapsuleSelect id="sched-cadence" className="agent-modal-select" variant="compact"
                  selectedLabel={schedCadence === "once" ? "单次（1小时后）" : schedCadence === "daily" ? "每天" : "每周"}
                  value={schedCadence}
                  onChange={(e) => setSchedCadence(e.target.value as "once" | "daily" | "weekly")}>
                  <option value="daily">每天</option>
                  <option value="weekly">每周</option>
                  <option value="once">单次（1小时后）</option>
                </CapsuleSelect>
              </div>
            </div>
            <div className="agent-modal-field">
              <label htmlFor="sched-text">巡检指令</label>
              <textarea id="sched-text" className="keyline-input agent-modal-textarea" rows={3}
                required value={schedText} placeholder="说明每次定时唤醒需要检查与汇总什么内容…"
                onChange={(e) => setSchedText(e.target.value)} />
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
