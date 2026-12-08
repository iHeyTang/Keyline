import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type FormEvent,
} from "react";
import {
  Button, CapsuleSelect, Modal, TextField,
} from "../../packages/ui/index.js";
import type {
  ActivityFeedItem, AgentContextResource, AgentMemoryMode, AgentProfile, ApprovalRequest, Artifact,
  BackgroundTask, Channel, ExtensionHandoff, GoalRecord, GoalStatus, InboxItem, LightBrainConfig,
  MailboxMessage, MatterDocument, MatterSummary, MatterXray, Organization,
  Run, RuntimeProviderRecord, Snapshot, TaskSchedule, WorkspacePolicy,
} from "../../packages/agent/protocol.ts";
import { extractMentionTokens, matchAgentMentionQuery } from "../../packages/agent/agent-mention.ts";
import { formatRunElapsedDuration } from "../../packages/agent/execution-trace.ts";
import { RESOURCE_LABELS } from "../shared/agent-context-routing";
import { emptyAgentDraft, type AgentDraft, type AgentDraftAttachment } from "./agent-draft";
import { AgentArtifactCard, AgentArtifactPreview } from "./AgentArtifactPreview";
import { AgentComposer, MAX_ATTACHMENT_BYTES, type DraftUpdate } from "./AgentComposer";
import { AgentLoading } from "./AgentLoading";
import { AgentMarkdown } from "./AgentMarkdown";
import { AgentRunError } from "./AgentRunError";
import {
  agentCode, agentTone, DecisionCard, GoalsTasksView, MATTER_PHASE_META, SettingsView, TeamOrgView,
  type CliLogEntry, type SettingsPageId,
} from "./PaperclipViews";
import { MatterXrayView, type XrayTab } from "./MatterXrayView";
import {
  DocumentSidebar, formatRelativeDay, InlineDocAttachmentCard, InlinePlanSidebarButton,
} from "./DocumentSidebar";
import { InboxView } from "./InboxView";
import { DeskHeader, DeskHeaderProvider } from "./DeskHeader";
import {
  FirstAgentOnboardingStage,
  OrgEditModal,
  OrgOnboardingStage,
  OrgSwitcher,
  type FirstAgentPayload,
} from "./OnboardingFlow";
import {
  readAgentModelOverride,
  withAgentModelOverride,
} from "./runtime-provider-picker";
import { CopyActionIcon, RunExecutionTrace } from "./RunExecutionTrace";
import { RuntimeModelSelect, type RuntimeModelAiContext } from "./RuntimeModelSelect";
import {
  findCanonicalDirectChannel,
  isExpertDirectSelected,
  isTopicChannel,
  isTopicSelected,
  resolveActiveDirectChannel,
  selectTopicChannels,
} from "./chat-channel-model";
import "./agent-workspace.css";
import "./paperclip-desk.css";

export type DeskSection = "chat" | "inbox" | "tasks" | "team" | "settings";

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
  organizations?: Organization[];
  activeOrgId?: string | null;
  channels: Channel[];
  agents: AgentProfile[];
  secretaryAgentId?: string;
  providers: RuntimeProviderRecord[];
  lightBrain: LightBrainConfig;
  approvals: ApprovalRequest[];
  mailbox: MailboxMessage[];
  goals?: GoalRecord[];
  matters?: MatterSummary[];
  allTasks?: BackgroundTask[];
  schedules?: TaskSchedule[];
  activity?: ActivityFeedItem[];
  documents?: MatterDocument[];
  inbox?: InboxItem[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  snapshot: Snapshot;
}

interface WorkspaceOpenTarget {
  section?: DeskSection | "dashboard" | "capabilities";
  settingsPage?: SettingsPageId;
  channelId?: string;
  agentId?: string;
  taskId?: string;
  draftText?: string;
  sendImmediately?: boolean;
  attachments?: { id: string; name: string; type?: string; contextId?: string; base64?: string }[];
}

const DEFAULT_CHANNEL = "channel:general";
const DEFAULT_SECRETARY_CHANNEL_ID = DEFAULT_CHANNEL;
const LAST_CHANNEL_KEY = "keyline.agent.v2.lastTopicId";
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

function normalizeSection(raw?: string | null): DeskSection {
  if (raw === "inbox" || raw === "tasks" || raw === "chat" || raw === "team" || raw === "settings") {
    return raw;
  }
  return "tasks";
}

function readStoredSection(): DeskSection {
  try {
    return normalizeSection(localStorage.getItem(LAST_SECTION_KEY));
  } catch { /* ignore */ }
  return "tasks";
}

function starterPromptsFor(agent?: AgentProfile): string[] {
  switch (agent?.slug.toLowerCase()) {
    case "coder":
      return [
        "帮我排查一段报错日志的根本原因",
        "重构这段代码并补充关键边界测试",
        "对比两个实现方案的优缺点与取舍",
      ];
    case "ppt":
      return [
        "把这份内容整理成 10 页演示文稿大纲",
        "提炼一页高管汇报的核心结论与视觉建议",
        "为产品发布策划结构化幻灯片脚本",
      ];
    case "video":
      return [
        "写一份 60 秒产品亮点口播脚本",
        "把这段文字拆成镜头分镜与画面说明",
        "润色并整理这批视频字幕文案",
      ];
    case "reviewer":
      return [
        "对这份方案做一次严格的质量审校",
        "检查这段实现是否存在遗漏和边界隐患",
        "列出按优先级排序的修改建议清单",
      ];
    case "coordinator":
      return [
        "把这个复杂目标拆解成可落地的推进计划",
        "梳理本周关键里程碑与角色分工",
        "识别项目里的依赖阻塞并给出应对方案",
      ];
    default:
      return [
        "帮我整理今天的工作重点与待办事项",
        "把一段零散笔记提炼成清晰的结构化总结",
        "介绍一下你可以帮我处理哪些日常任务",
      ];
  }
}

function NavIcon({ kind }: { kind: Exclude<DeskSection, "settings"> }) {
  switch (kind) {
    case "chat":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.2 5.2A2.2 2.2 0 0 1 5.4 3h9.2a2.2 2.2 0 0 1 2.2 2.2v6.6A2.2 2.2 0 0 1 14.6 14H8.2l-3.6 2.8V14h-.2a1.2 1.2 0 0 1-1.2-1.2V5.2Z" />
          <path d="M6.8 7.5h6.4M6.8 10.4h4.2" />
        </svg>
      );
    case "inbox":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.4 11.4 5.2 4.8A1.8 1.8 0 0 1 6.9 3.5h6.2a1.8 1.8 0 0 1 1.7 1.3l1.8 6.6v3.5a1.6 1.6 0 0 1-1.6 1.6H5a1.6 1.6 0 0 1-1.6-1.6v-3.5Z" />
          <path d="M3.5 11.4h3.9l1.2 2h2.8l1.2-2h3.9" />
        </svg>
      );
    case "tasks":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3.2" y="3.2" width="13.6" height="13.6" rx="3" />
          <path d="M6.8 10.1 9 12.3l4.4-4.6" />
        </svg>
      );
    case "team":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="10" cy="5.2" r="2.3" />
          <circle cx="4.8" cy="14.2" r="2" />
          <circle cx="15.2" cy="14.2" r="2" />
          <path d="M10 7.5v2.6m0 0H4.8v2.1m5.2-2.1h5.2v2.1" />
        </svg>
      );
  }
}

export function AgentWorkspaceWindow({
  initialChannelId,
  initialAgentId,
  draft: controlledDraft,
  onDraftChange,
}: AgentWorkspaceProps = {}) {
  const [section, setSectionState] = useState<DeskSection>(() => (initialChannelId || initialAgentId ? "chat" : readStoredSection()));
  const [headerSlotEl, setHeaderSlotEl] = useState<HTMLDivElement | null>(null);
  const [settingsPage, setSettingsPage] = useState<SettingsPageId>("ai");
  const convSearchRef = useRef<HTMLInputElement | null>(null);
  const [convQuery, setConvQuery] = useState("");
  const [bundle, setBundle] = useState<WorkspaceBundle | null>(null);
  const [channelId, setChannelIdState] = useState<string>(() => initialChannelId || readStoredChannel());
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [xrayMatterId, setXrayMatterId] = useState<string | null>(null);
  const [xrayInitialTab, setXrayInitialTab] = useState<XrayTab>("overview");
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
  const chatMenuRef = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);
  const [showLatest, setShowLatest] = useState(false);
  const [chatMenuOpen, setChatMenuOpen] = useState(false);

  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState("");
  const [cliFeedback, setCliFeedback] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [probing, setProbing] = useState(false);
  const autoDiscoveredRef = useRef(false);
  const discoveringRef = useRef(false);
  const lastOnboardingDiscoverKeyRef = useRef("");
  const [logsByRun, setLogsByRun] = useState<Record<string, CliLogEntry[]>>({});
  const [xrayByMatter, setXrayByMatter] = useState<Record<string, MatterXray>>({});
  const [chatPreviewArtifact, setChatPreviewArtifact] = useState<Artifact | null>(null);
  const [modal, setModal] = useState<"agent" | "task" | "goal" | "schedule" | null>(null);

  // Agent form state
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [agentName, setAgentName] = useState("");
  const [agentRoleTitle, setAgentRoleTitle] = useState("");
  const [agentReportsTo, setAgentReportsTo] = useState("");
  const [agentDesc, setAgentDesc] = useState("");
  const [agentProviderId, setAgentProviderId] = useState("builtin-api");
  const [agentCliModel, setAgentCliModel] = useState("");
  const [agentFormAiSettings, setAgentFormAiSettings] = useState<RuntimeModelAiContext | null>(null);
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
  const [goalOwnerId, setGoalOwnerId] = useState("");

  // Schedule form state
  const [schedTitle, setSchedTitle] = useState("");
  const [schedText, setSchedText] = useState("");
  const [schedCadence, setSchedCadence] = useState<"once" | "daily" | "weekly">("daily");
  const [schedAgentId, setSchedAgentId] = useState("agent:general");

  const [pendingTarget, setPendingTarget] = useState<WorkspaceOpenTarget | null>(null);
  const [docSidebarOpen, setDocSidebarOpen] = useState<boolean>(() => {
    try { return localStorage.getItem("keyline.paperclip.docSidebar") === "1"; } catch { return false; }
  });
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [creatingOrg, setCreatingOrg] = useState(false);
  const [orgSwitcherOpen, setOrgSwitcherOpen] = useState(false);
  const [editingOrg, setEditingOrg] = useState<Organization | null>(null);
  const [onboardingBusy, setOnboardingBusy] = useState(false);
  const [onboardingError, setOnboardingError] = useState("");
  const [onboardingDiscovering, setOnboardingDiscovering] = useState(false);

  const setDocSidebarVisible = useCallback((open: boolean) => {
    setDocSidebarOpen(open);
    try { localStorage.setItem("keyline.paperclip.docSidebar", open ? "1" : "0"); } catch { /* ignore */ }
  }, []);

  const openDocumentInSidebar = useCallback((doc: MatterDocument) => {
    setActiveDocId(doc.id);
    setDocSidebarVisible(true);
  }, [setDocSidebarVisible]);

  const loadBundle = useCallback(async (targetChannel?: string, targetOrgId?: string) => {
    const cid = targetChannel ?? channelId;
    try {
      const next = await workspaceRpc<WorkspaceBundle>("channel_workspace_bundle", {
        channelId: cid,
        ...(targetOrgId ? { orgId: targetOrgId } : {}),
      });
      setBundle(next);
      setError("");
      return next;
    } catch (failure) {
      setError(errorText(failure));
      return null;
    }
  }, [channelId]);

  useEffect(() => {
    void loadBundle(channelId);
  }, [channelId, loadBundle]);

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
    () => resolveActiveDirectChannel(bundle?.channels ?? [], channelId, bundle?.agents ?? []),
    [bundle, channelId],
  );

  useEffect(() => {
    if (bundle && currentChannel && currentChannel.id !== channelId) {
      setChannelId(currentChannel.id);
    }
  }, [bundle, currentChannel, channelId, setChannelId]);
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
  const secretaryAgent = useMemo(
    () => (bundle?.secretaryAgentId ? agentsById.get(bundle.secretaryAgentId) : undefined)
      ?? bundle?.agents.find((a) => a.isSecretary)
      ?? bundle?.agents[0],
    [bundle, agentsById],
  );
  const runningRun = bundle?.snapshot.runs.find((r) => r.status === "running");
  const hasRuns = Boolean(bundle?.snapshot.runs.length);
  const canRestart = Boolean(currentChannel && hasRuns && !sending && !restarting && !runningRun);

  const matters = useMemo(() => bundle?.matters ?? [], [bundle?.matters]);
  const mattersBySourceRun = useMemo(() => {
    const map = new Map<string, MatterSummary[]>();
    for (const m of matters) {
      if (!m.task.sourceRunId) continue;
      const list = map.get(m.task.sourceRunId) ?? [];
      list.push(m);
      map.set(m.task.sourceRunId, list);
    }
    return map;
  }, [matters]);

  const openExternalLink = useCallback((url: string) => {
    void invoke("agent_open_link", { url }).catch((failure) => setError(errorText(failure)));
  }, []);

  const organizations = useMemo(() => bundle?.organizations ?? [], [bundle?.organizations]);
  const activeOrgId = bundle?.activeOrgId ?? null;
  const activeOrg = useMemo(
    () => organizations.find((o) => o.id === activeOrgId) ?? organizations[0],
    [organizations, activeOrgId],
  );
  const activeAgents = useMemo(
    () => (bundle?.agents ?? []).filter((a) => !a.archived),
    [bundle?.agents],
  );
  const needsFirstOrg = Boolean(bundle && organizations.length === 0);
  const needsFirstAgent = Boolean(bundle && !needsFirstOrg && activeOrg && activeAgents.length === 0);
  const showOrgOnboarding = Boolean(bundle && (needsFirstOrg || creatingOrg) && section !== "settings");
  const showFirstAgentOnboarding = Boolean(
    bundle && !showOrgOnboarding && needsFirstAgent && section !== "settings",
  );

  const handleSelectOrg = useCallback(async (orgId: string) => {
    setOnboardingError("");
    setCreatingOrg(false);
    setXrayMatterId(null);
    setSelectedTaskId(null);
    setActiveDocId(null);
    setDocSidebarVisible(false);
    try {
      await workspaceRpc("organization_set_active", { orgId });
      const next = await loadBundle("", orgId);
      const nextCh = next ? resolveActiveDirectChannel(next.channels, "", next.agents) : undefined;
      if (nextCh) setChannelId(nextCh.id);
      if (section === "settings") setSection("tasks");
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadBundle, section, setChannelId, setDocSidebarVisible, setSection]);

  const handleCreateOrg = useCallback(async (payload: { name: string; mission: string; color: string }) => {
    setOnboardingBusy(true);
    setOnboardingError("");
    try {
      const created = await workspaceRpc<Organization>("organization_upsert", {
        name: payload.name,
        mission: payload.mission,
        color: payload.color,
        activate: true,
      });
      setCreatingOrg(false);
      setXrayMatterId(null);
      setSelectedTaskId(null);
      setActiveDocId(null);
      setDocSidebarVisible(false);
      await loadBundle("", created.id);
      setSection("chat");
    } catch (failure) {
      setOnboardingError(errorText(failure));
    } finally {
      setOnboardingBusy(false);
    }
  }, [loadBundle, setDocSidebarVisible, setSection]);

  const handleSaveOrgEdit = useCallback(async (payload: { id: string; name: string; mission: string; color: string }) => {
    await workspaceRpc<Organization>("organization_upsert", {
      id: payload.id,
      name: payload.name,
      mission: payload.mission,
      color: payload.color,
      activate: false,
    });
    await loadBundle();
  }, [loadBundle]);

  const handleDeleteOrg = useCallback(async (id: string) => {
    const res = await workspaceRpc<{ deleted: boolean; nextActiveOrgId: string | null }>("organization_delete", { id });
    setXrayMatterId(null);
    setSelectedTaskId(null);
    setActiveDocId(null);
    setDocSidebarVisible(false);
    setCreatingOrg(false);
    const next = await loadBundle("", res.nextActiveOrgId ?? undefined);
    const nextCh = next ? resolveActiveDirectChannel(next.channels, "", next.agents) : undefined;
    setChannelId(nextCh?.id ?? "");
    if (!res.nextActiveOrgId && section === "settings") {
      setSection("chat");
    }
  }, [loadBundle, section, setChannelId, setDocSidebarVisible, setSection]);

  const handleCreateFirstAgent = useCallback(async (payload: FirstAgentPayload) => {
    if (!activeOrg) return;
    setOnboardingBusy(true);
    setOnboardingError("");
    try {
      const created = await workspaceRpc<AgentProfile>("agent_upsert", {
        orgId: activeOrg.id,
        name: payload.name,
        roleTitle: payload.roleTitle,
        description: payload.description,
        systemPrompt: payload.systemPrompt,
        runtimeProviderId: payload.runtimeProviderId,
        ...(payload.model?.trim() ? { runtimeOverride: { model: payload.model.trim() } } : {}),
        avatar: { icon: "sparkles", color: payload.color },
        workspacePolicy: "isolated_dir",
        memoryMode: "read_global_write_private",
        isSecretary: true,
      });
      const next = await loadBundle("", activeOrg.id);
      const direct = next
        ? (findCanonicalDirectChannel(next.channels, created.id) ?? next.channels[0])
        : undefined;
      if (direct) setChannelId(direct.id);
      setSection("chat");
      requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
    } catch (failure) {
      setOnboardingError(errorText(failure));
    } finally {
      setOnboardingBusy(false);
    }
  }, [activeOrg, loadBundle, setChannelId, setSection]);

  const handleOnboardingDiscoverRuntimes = useCallback(async () => {
    if (discoveringRef.current) return;
    discoveringRef.current = true;
    setOnboardingDiscovering(true);
    try {
      await workspaceRpc<RuntimeProviderRecord[]>("runtime_discover");
      await loadBundle();
    } catch { /* non-fatal */ } finally {
      discoveringRef.current = false;
      setOnboardingDiscovering(false);
    }
  }, [loadBundle]);

  const ensureDirectChannel = useCallback(async (agent: AgentProfile): Promise<string> => {
    const existing = findCanonicalDirectChannel(bundle?.channels ?? [], agent.id);
    if (existing) {
      setChannelId(existing.id);
      return existing.id;
    }
    const created = await workspaceRpc<Channel>("channel_create", {
      ...(activeOrgId ? { orgId: activeOrgId } : {}),
      kind: "direct",
      title: agent.name,
      description: agent.description,
      primaryAgentId: agent.id,
      defaultCwd: agent.defaultCwd,
    });
    setChannelId(created.id);
    await loadBundle(created.id);
    return created.id;
  }, [activeOrgId, bundle?.channels, loadBundle, setChannelId]);

  const sendPayload = useCallback(async (payload: AgentDraft, targetChannelId: string) => {
    const text = payload.text.trim();
    if (!text && payload.attachments.length === 0) return false;
    setSending(true);
    setError("");
    const mentions = extractMentionTokens(text);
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
        setXrayMatterId(target.taskId);
        setXrayInitialTab("overview");
        setSection("tasks");
        return;
      }
      if (target.settingsPage) {
        setSettingsPage(target.settingsPage);
        setSection("settings");
        return;
      }
      if (target.section) {
        const nextSection = normalizeSection(target.section);
        setSection(nextSection);
        if (nextSection === "settings") return;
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
    if (showFirstAgentOnboarding) {
      lastOnboardingDiscoverKeyRef.current = activeOrgId || "__default__";
    }
    void handleOnboardingDiscoverRuntimes();
  }, [bundle, showFirstAgentOnboarding, activeOrgId, handleOnboardingDiscoverRuntimes]);

  useEffect(() => {
    if (!showFirstAgentOnboarding) {
      lastOnboardingDiscoverKeyRef.current = "";
      return;
    }
    const key = activeOrgId || "__default__";
    if (!autoDiscoveredRef.current || lastOnboardingDiscoverKeyRef.current === key) return;
    lastOnboardingDiscoverKeyRef.current = key;
    void handleOnboardingDiscoverRuntimes();
  }, [showFirstAgentOnboarding, activeOrgId, handleOnboardingDiscoverRuntimes]);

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
    const trimmed = submission.text.trim().toLowerCase();
    if (submission.attachments.length === 0 && (trimmed === "/new" || trimmed === "/clear")) {
      updateDraft((current) => (current === submission ? emptyAgentDraft() : current));
      if (canRestart) {
        await handleRestartChannel();
      }
      return;
    }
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

  useEffect(() => {
    setChatMenuOpen(false);
  }, [currentChannel?.id, section]);

  useEffect(() => {
    if (!chatMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && chatMenuRef.current?.contains(target)) return;
      setChatMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setChatMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [chatMenuOpen]);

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

  const loadingLogsRef = useRef<Set<string>>(new Set());
  const loadRunLogs = useCallback(async (runId: string) => {
    if (loadingLogsRef.current.has(runId)) return;
    loadingLogsRef.current.add(runId);
    try {
      const entries = await workspaceRpc<CliLogEntry[]>("run_logs", { runId, limit: 250 });
      setLogsByRun((prev) => ({ ...prev, [runId]: entries }));
    } catch {
      setLogsByRun((prev) => (prev[runId] ? prev : { ...prev, [runId]: [] }));
    } finally {
      loadingLogsRef.current.delete(runId);
    }
  }, []);

  const loadMatterXray = useCallback(async (rootTaskId: string) => {
    try {
      const xray = await workspaceRpc<MatterXray>("matter_xray", { taskId: rootTaskId });
      setXrayByMatter((prev) => ({ ...prev, [xray.matter.task.id]: xray, [rootTaskId]: xray }));
    } catch (failure) {
      setError(errorText(failure));
    }
  }, []);

  const openMatterXray = useCallback((rootTaskId: string, tab: XrayTab = "overview") => {
    setSelectedTaskId(rootTaskId);
    setXrayMatterId(rootTaskId);
    setXrayInitialTab(tab);
    setSection("tasks");
    void loadMatterXray(rootTaskId);
  }, [loadMatterXray, setSection]);

  useEffect(() => {
    if (section !== "tasks") return;
    const targetId = xrayMatterId ?? selectedTaskId ?? matters[0]?.task.id;
    if (targetId) void loadMatterXray(targetId);
  }, [section, xrayMatterId, selectedTaskId, matters, loadMatterXray]);

  const resolveApproval = async (
    approvalId: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
  ) => {
    try {
      await workspaceRpc("approval_resolve", {
        approvalId,
        status,
        ...(chosenOptionId ? { chosenOptionId } : {}),
        ...(note ? { note } : {}),
      });
      await loadBundle();
      if (selectedTaskId) await loadMatterXray(selectedTaskId);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleInstructMatter = async (rootTaskId: string, instruction: string) => {
    try {
      const xray = await workspaceRpc<MatterXray>("matter_instruct", { taskId: rootTaskId, instruction });
      setXrayByMatter((prev) => ({ ...prev, [xray.matter.task.id]: xray }));
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleNewTopic = async () => {
    const targetAgent = primaryAgent
      ?? bundle?.agents.find((a) => !a.archived)
      ?? secretaryAgent;
    if (!targetAgent) return;
    try {
      const timeLabel = clockFormatter.format(new Date());
      const created = await workspaceRpc<Channel>("channel_create", {
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        id: `channel:topic:${crypto.randomUUID().slice(0, 12)}`,
        kind: "direct",
        title: `新对话 · ${timeLabel}`,
        description: `与 ${targetAgent.name} 的独立话题`,
        primaryAgentId: targetAgent.id,
        defaultCwd: targetAgent.defaultCwd,
      });
      setChannelId(created.id);
      setSection("chat");
      await loadBundle(created.id);
      requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleArchiveChannel = async (ch: Channel) => {
    try {
      await workspaceRpc("channel_update", { id: ch.id, archived: true });
      let nextChannelId = channelId;
      if (channelId === ch.id) {
        const remaining = (bundle?.channels ?? []).filter((c) => c.id !== ch.id && !c.archived && c.kind === "direct");
        const targetAgent = (ch.primaryAgentId ? agentsById.get(ch.primaryAgentId) : undefined)
          ?? bundle?.agents.find((a) => !a.archived);
        const fallback = (targetAgent ? findCanonicalDirectChannel(remaining, targetAgent.id) : undefined)
          ?? remaining[0];
        if (fallback) {
          nextChannelId = fallback.id;
          setChannelId(fallback.id);
        } else if (targetAgent) {
          nextChannelId = await ensureDirectChannel(targetAgent);
        }
      }
      await loadBundle(nextChannelId);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  // --- Modal Openers ---

  const openCreateAgentModal = (provider?: RuntimeProviderRecord) => {
    setEditingAgentId(null);
    setAgentName(provider ? provider.name.replace(/\s*CLI$/i, " 专员") : "");
    setAgentRoleTitle("");
    setAgentReportsTo("");
    setAgentDesc("");
    setAgentProviderId(provider?.id ?? "builtin-api");
    setAgentCliModel("");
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
    void invoke<RuntimeModelAiContext>("ai_settings").then((value) => setAgentFormAiSettings(value)).catch(() => {});
  };

  const openEditAgentModal = (agent: AgentProfile) => {
    setEditingAgentId(agent.id);
    setAgentName(agent.name);
    setAgentRoleTitle(agent.roleTitle ?? "");
    setAgentReportsTo(agent.reportsToAgentId ?? "");
    setAgentDesc(agent.description);
    setAgentProviderId(agent.runtimeProviderId);
    setAgentCliModel(readAgentModelOverride(agent));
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
    void invoke<RuntimeModelAiContext>("ai_settings").then((value) => setAgentFormAiSettings(value)).catch(() => {});
  };

  const openNewGoalModal = (existing?: GoalRecord) => {
    setEditingGoalId(existing?.id ?? null);
    setGoalTitle(existing?.title ?? "");
    setGoalDesc(existing?.description ?? "");
    setGoalStatus(existing?.status ?? "active");
    setGoalOwnerId(existing?.ownerAgentId ?? (bundle?.agents?.[0]?.id ?? ""));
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
    setSchedAgentId(bundle?.agents?.[0]?.id ?? "agent:general");
    setModal("schedule");
  };

  const handleArchiveAgent = async (agentId: string) => {
    try {
      await workspaceRpc("agent_archive", { id: agentId, archived: true });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  // --- Form Submissions ---

  const submitAgentForm = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!agentName.trim()) return;
    const existing = editingAgentId ? agentsById.get(editingAgentId) : undefined;
    const nextRuntimeOverride = withAgentModelOverride(existing?.runtimeOverride, agentCliModel);
    const extensionsList = ruleExtensions.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    const keywordsList = ruleKeywords.split(/[,，]+/).map((s) => s.trim()).filter(Boolean);
    try {
      await workspaceRpc<AgentProfile>("agent_upsert", {
        ...(editingAgentId ? { id: editingAgentId } : {}),
        ...(activeOrgId && !editingAgentId ? { orgId: activeOrgId } : {}),
        ...(existing ? { slug: existing.slug } : {}),
        name: agentName.trim(),
        roleTitle: agentRoleTitle.trim(),
        reportsToAgentId: agentReportsTo || undefined,
        description: agentDesc.trim(),
        runtimeProviderId: agentProviderId,
        ...(nextRuntimeOverride ? { runtimeOverride: nextRuntimeOverride } : {}),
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

  const submitTaskForm = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!taskTitle.trim() || !taskText.trim()) return;
    try {
      const created = await workspaceRpc<MatterSummary>("matter_create", {
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        requestId: crypto.randomUUID(),
        title: taskTitle.trim(),
        text: taskText.trim(),
        ...(currentChannel?.id ? { channelId: currentChannel.id } : {}),
        ...(taskAssigneeId ? { ownerAgentId: taskAssigneeId } : {}),
        ...(taskReviewerId ? { reviewerAgentId: taskReviewerId } : {}),
        ...(taskGoalId ? { goalId: taskGoalId } : {}),
      });
      if (taskDepId) {
        await workspaceRpc("task_dependency_add", { taskId: created.task.id, dependsOnTaskId: taskDepId });
      }
      setModal(null);
      setSelectedTaskId(created.task.id);
      setXrayMatterId(created.task.id);
      setXrayInitialTab("overview");
      setSection("tasks");
      await loadBundle();
      await loadMatterXray(created.task.id);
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
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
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
          ...(activeOrgId ? { orgId: activeOrgId } : {}),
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

  const normalizedQuery = convQuery.trim().toLowerCase();
  const topicChannels = useMemo(
    () => selectTopicChannels(bundle?.channels ?? [], agentsById, convQuery),
    [bundle?.channels, agentsById, convQuery],
  );

  const directChatAgents = useMemo(() => {
    const list = (bundle?.agents ?? []).filter((a) => !a.archived);
    if (!normalizedQuery) return list;
    return list.filter((a) => matchAgentMentionQuery(a, normalizedQuery) < Infinity);
  }, [bundle?.agents, normalizedQuery]);

  const pendingApprovals = bundle?.approvals ?? [];
  const pendingCount = pendingApprovals.length;
  const inboxItems = bundle?.inbox ?? [];
  const inboxPendingCount = inboxItems.length;
  const inboxUrgentCount = useMemo(
    () => inboxItems.filter((item) => item.kind === "decision" || item.kind === "plan_review").length,
    [inboxItems],
  );
  const channelDocs = bundle?.documents ?? [];
  const docsBySourceRun = useMemo(() => {
    const map = new Map<string, MatterDocument[]>();
    for (const doc of channelDocs) {
      if (!doc.sourceRunId) continue;
      const list = map.get(doc.sourceRunId) ?? [];
      list.push(doc);
      map.set(doc.sourceRunId, list);
    }
    return map;
  }, [channelDocs]);
  const visibleRunIdSet = useMemo(
    () => new Set((bundle?.snapshot.runs ?? []).map((r) => r.id)),
    [bundle?.snapshot.runs],
  );
  const standaloneChannelDocs = useMemo(
    () => channelDocs.filter((d) => !d.sourceRunId || !visibleRunIdSet.has(d.sourceRunId)),
    [channelDocs, visibleRunIdSet],
  );

  const handleCopyMessage = useCallback(async (msgId: string, text: string) => {
    try {
      await invoke("copy_text", { text });
    } catch {
      try { await navigator.clipboard.writeText(text); } catch { /* ignore */ }
    }
    setCopiedMsgId(msgId);
    window.setTimeout(() => setCopiedMsgId((prev) => (prev === msgId ? null : prev)), 1500);
  }, []);

  const activeMatterCount = useMemo(
    () => matters.filter((m) => (
      m.matterPhase === "triaged" || m.matterPhase === "planning" || m.matterPhase === "running"
      || m.matterPhase === "recovering" || m.matterPhase === "needs_boss" || m.matterPhase === "finalizing"
    )).length,
    [matters],
  );
  const backstageExpertCount = useMemo(
    () => (bundle?.agents ?? []).filter((a) => !a.isSecretary && !a.archived).length,
    [bundle?.agents],
  );
  const starterPrompts = useMemo(
    () => starterPromptsFor(primaryAgent ?? secretaryAgent),
    [primaryAgent, secretaryAgent],
  );
  const primaryAgentBusy = Boolean((primaryAgent ?? secretaryAgent) && (bundle?.activeRunCounts.byAgent[(primaryAgent ?? secretaryAgent)!.id] ?? 0) > 0);
  const primaryAgentDotState: "busy" | "ready" | "offline" = primaryAgentBusy
    ? "busy"
    : primaryProvider?.available
      ? "ready"
      : "offline";

  const selectedProvider = (bundle?.providers ?? []).find((p) => p.id === agentProviderId);
  const selectedTaskAssignee = (bundle?.agents ?? []).find((a) => a.id === taskAssigneeId);
  const selectedTaskReviewer = (bundle?.agents ?? []).find((a) => a.id === taskReviewerId);
  const selectedTaskGoal = (bundle?.goals ?? []).find((g) => g.id === taskGoalId);
  const selectedTaskDep = matters.find((m) => m.task.id === taskDepId)?.task;
  const selectedGoalOwner = (bundle?.agents ?? []).find((a) => a.id === goalOwnerId);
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
      } else if (showOrgOnboarding || showFirstAgentOnboarding) {
        return;
      } else if (key === "1") {
        event.preventDefault();
        setSection("tasks");
      } else if (key === "2") {
        event.preventDefault();
        setSection("inbox");
      } else if (key === "3") {
        event.preventDefault();
        setSection("chat");
      } else if (key === "4") {
        event.preventDefault();
        setSection("team");
      } else if (key === "k") {
        event.preventDefault();
        setSection("chat");
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            convSearchRef.current?.focus();
            convSearchRef.current?.select();
          });
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modal, showFirstAgentOnboarding, showOrgOnboarding, setSection]);

  const macShortcut = navigator.platform.toLowerCase().includes("mac") ? "⌘" : "Ctrl+";
  const isOnboardingCard = showOrgOnboarding || showFirstAgentOnboarding;
  const hideSidebar = isOnboardingCard
    || ((needsFirstOrg || needsFirstAgent) && section === "settings");

  return (
    <div
      className="pp-desk"
      data-full-bleed={hideSidebar ? "true" : undefined}
      data-onboarding-canvas={isOnboardingCard ? "true" : undefined}
    >
      {/* Floating Rounded Sidebar Card (macOS System Settings Grammar) */}
      {!hideSidebar && (
        <aside className="pp-sidebar" aria-label="Keyline 主导航">
          <div className="pp-sidebar-traffic-drag" data-tauri-drag-region aria-hidden="true" />
          <OrgSwitcher
            organizations={organizations}
            activeOrg={activeOrg}
            open={orgSwitcherOpen}
            onOpenChange={setOrgSwitcherOpen}
            onSelectOrg={(orgId) => { void handleSelectOrg(orgId); }}
            onCreateNewOrg={() => {
              setOnboardingError("");
              setCreatingOrg(true);
              if (section === "settings") setSection("tasks");
            }}
            onEditCurrentOrg={(org) => setEditingOrg(org)}
          />

          {/* Primary App Navigation (+ New Task / Tasks / Inbox / Chat / Experts) */}
        <div className="pp-sidebar-cta-wrap">
          <button
            type="button"
            className="pp-sidebar-new-task-btn"
            title={activeAgents.length === 0 ? "请先为当前组织添加第一位智能体" : "新建顶层任务"}
            disabled={activeAgents.length === 0}
            onClick={() => openNewTaskModal()}
          >
            <span aria-hidden="true">+</span>
            <span>新建任务</span>
          </button>
        </div>

        <nav className="pp-sidebar-nav" aria-label="主功能导航">
          <button
            type="button"
            className="pp-nav-item"
            title={`任务列表 (${macShortcut}1)`}
            aria-current={!showFirstAgentOnboarding && section === "tasks" ? "page" : undefined}
            disabled={activeAgents.length === 0}
            onClick={() => {
              setXrayMatterId(null);
              setSection("tasks");
            }}
          >
            <NavIcon kind="tasks" />
            <span className="pp-nav-label">任务</span>
            {activeMatterCount > 0 && <span className="pp-tab-badge">{activeMatterCount}</span>}
          </button>

          <button
            type="button"
            className="pp-nav-item"
            title={`收件箱 (${macShortcut}2)`}
            aria-current={!showFirstAgentOnboarding && section === "inbox" ? "page" : undefined}
            disabled={activeAgents.length === 0}
            onClick={() => setSection("inbox")}
          >
            <NavIcon kind="inbox" />
            <span className="pp-nav-label">收件箱</span>
            {inboxPendingCount > 0 && (
              <span className="pp-tab-badge" data-tone={inboxUrgentCount > 0 ? "warn" : undefined}>
                {inboxPendingCount}
              </span>
            )}
          </button>

          <button
            type="button"
            className="pp-nav-item"
            title={`对话 (${macShortcut}3)`}
            aria-current={!showFirstAgentOnboarding && section === "chat" ? "page" : undefined}
            disabled={activeAgents.length === 0}
            onClick={() => setSection("chat")}
          >
            <NavIcon kind="chat" />
            <span className="pp-nav-label">对话</span>
          </button>

          <button
            type="button"
            className="pp-nav-item"
            title={`专家 (${macShortcut}4)`}
            aria-current={!showFirstAgentOnboarding && section === "team" ? "page" : undefined}
            disabled={activeAgents.length === 0}
            onClick={() => setSection("team")}
          >
            <NavIcon kind="team" />
            <span className="pp-nav-label">专家</span>
          </button>
        </nav>

        {/* Bottom Settings Entry */}
        <div className="pp-sidebar-foot">
          <button
            type="button"
            className="pp-nav-item"
            title={`系统设置 (${macShortcut},)`}
            aria-current={section === "settings" ? "page" : undefined}
            onClick={() => setSection(section === "settings" ? "tasks" : "settings")}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="8" cy="8" r="2.2" />
              <path d="M8 2.2v1.5m0 8.6v1.5M2.2 8h1.5m8.6 0h1.5M3.9 3.9l1.1 1.1m6 6 1.1 1.1M12.1 3.9 11 5m-6 6-1.1 1.1" />
            </svg>
            <span className="pp-nav-label">设置</span>
            <span className="pp-foot-shortcut">{macShortcut},</span>
          </button>
        </div>
      </aside>
      )}

        {/* Right Content Column: Clean Opaque Canvas + Top Bar + Main Stage */}
        <div className="pp-content-column">
          <header className="pp-shell-header" data-tauri-drag-region>
            {hideSidebar && (
              <div className="pp-shell-traffic-spacer" data-tauri-drag-region aria-hidden="true" />
            )}
            <div className="pp-shell-header-slot" ref={setHeaderSlotEl} data-tauri-drag-region />
          </header>

          <main className="pp-main">
            <DeskHeaderProvider slot={headerSlotEl}>
        {showOrgOnboarding && (
          <OrgOnboardingStage
            isFirstOrg={needsFirstOrg}
            submitting={onboardingBusy}
            error={onboardingError}
            onCreateOrg={handleCreateOrg}
            onCancel={needsFirstOrg ? undefined : () => {
              setOnboardingError("");
              setCreatingOrg(false);
            }}
          />
        )}

        {showFirstAgentOnboarding && activeOrg && (
          <FirstAgentOnboardingStage
            organization={activeOrg}
            organizations={organizations}
            providers={bundle?.providers ?? []}
            discoveringRuntimes={onboardingDiscovering}
            submitting={onboardingBusy}
            error={onboardingError}
            onSelectOrg={(orgId) => { void handleSelectOrg(orgId); }}
            onEditCurrentOrg={(org) => setEditingOrg(org)}
            onDiscoverRuntimes={handleOnboardingDiscoverRuntimes}
            onCreateAgent={handleCreateFirstAgent}
          />
        )}

        {bundle && !showOrgOnboarding && !showFirstAgentOnboarding && section === "inbox" && (
          <InboxView
            pendingItems={inboxItems}
            agents={bundle?.agents ?? []}
            onRefresh={() => { void loadBundle(); }}
            onResolveApproval={(id, status, chosenOptionId, note) => resolveApproval(id, status, chosenOptionId, note)}
            onOpenMatter={(rootTaskId) => openMatterXray(rootTaskId, "overview")}
            onOpenLink={openExternalLink}
          />
        )}

        {bundle && !showOrgOnboarding && !showFirstAgentOnboarding && section === "tasks" && xrayMatterId && (
          <MatterXrayView
            xray={xrayByMatter[xrayMatterId]}
            fallbackMatter={matters.find((m) => m.task.id === xrayMatterId)}
            agents={bundle?.agents ?? []}
            approvals={pendingApprovals}
            logsByRun={logsByRun}
            initialTab={xrayInitialTab}
            onBack={() => setXrayMatterId(null)}
            onRefresh={(rootTaskId) => {
              void loadBundle();
              void loadMatterXray(rootTaskId);
            }}
            onResolveApproval={(id, status, chosenOptionId, note) => {
              void resolveApproval(id, status, chosenOptionId, note);
            }}
            onInstructMatter={handleInstructMatter}
            onStopTask={(taskId) => {
              void invoke("agent_task_stop", { taskId })
                .then(() => Promise.all([loadBundle(), loadMatterXray(xrayMatterId)]))
                .catch((f) => setError(errorText(f)));
            }}
            onRetryTask={(taskId) => {
              void invoke("agent_task_retry", { taskId })
                .then(() => Promise.all([loadBundle(), loadMatterXray(xrayMatterId)]))
                .catch((f) => setError(errorText(f)));
            }}
            onLoadLogs={(runId) => { void loadRunLogs(runId); }}
            onOpenLink={openExternalLink}
          />
        )}

        {bundle && !showOrgOnboarding && !showFirstAgentOnboarding && section === "tasks" && !xrayMatterId && (
          <GoalsTasksView
            goals={bundle?.goals ?? []}
            matters={matters}
            agents={bundle?.agents ?? []}
            schedules={bundle?.schedules ?? []}
            approvals={pendingApprovals}
            onOpenMatterXray={openMatterXray}
            onResolveApproval={(id, status, chosenOptionId, note) => {
              void resolveApproval(id, status, chosenOptionId, note);
            }}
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

        {bundle && !showOrgOnboarding && !showFirstAgentOnboarding && section === "team" && (
          <TeamOrgView
            agents={bundle?.agents ?? []}
            providers={bundle?.providers ?? []}
            matters={matters}
            activeRunCounts={bundle?.activeRunCounts ?? { total: 0, byAgent: {} }}
            onCreateAgent={(p) => openCreateAgentModal(p)}
            onEditAgent={(a) => openEditAgentModal(a)}
            onDeleteAgent={(agentId) => handleArchiveAgent(agentId)}
            onOpenAgentChat={(agentId) => {
              const ag = agentsById.get(agentId);
              if (ag) {
                void ensureDirectChannel(ag).then(() => setSection("chat"));
              }
            }}
            onOpenNewTask={(agentId) => openNewTaskModal(agentId)}
            onOpenMatterXray={openMatterXray}
          />
        )}

        {section === "settings" && (
          <SettingsView
            page={settingsPage}
            onChangePage={setSettingsPage}
            backLabel={needsFirstOrg ? "返回创建组织" : activeAgents.length === 0 ? "返回添加智能体" : undefined}
            onBack={(needsFirstOrg || activeAgents.length === 0) ? () => setSection("chat") : undefined}
          />
        )}

        {bundle && !showOrgOnboarding && !showFirstAgentOnboarding && section === "chat" && (
          <div className="pp-view-shell">
            <DeskHeader
              title={currentChannel && isTopicChannel(currentChannel)
                ? currentChannel.title
                : (primaryAgent?.name ?? currentChannel?.title ?? "对话")}
              badge={currentChannel && isTopicChannel(currentChannel) && primaryAgent ? (
                <span className="pp-phase-pill">{primaryAgent.name}</span>
              ) : undefined}
              actions={(
                <>
                  <Button
                    variant="glass"
                    aria-pressed={docSidebarOpen}
                    onClick={() => setDocSidebarVisible(!docSidebarOpen)}
                  >
                    {docSidebarOpen
                      ? "收起文档"
                      : channelDocs.length > 0
                        ? `文档 (${channelDocs.length})`
                        : "文档"}
                  </Button>
                  <Button variant="glass" onClick={() => { void handleNewTopic(); }}>
                    新对话
                  </Button>
                  <Button variant="glass" onClick={() => openNewTaskModal(primaryAgent?.id)}>
                    转为任务
                  </Button>
                  <div className="pp-header-more" ref={chatMenuRef}>
                    <Button
                      variant="glass"
                      iconOnly
                      aria-label="更多操作"
                      title="更多操作"
                      aria-haspopup="menu"
                      aria-expanded={chatMenuOpen}
                      onClick={() => setChatMenuOpen((open) => !open)}
                    >
                      <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                        <circle cx="3.2" cy="8" r="1.15" />
                        <circle cx="8" cy="8" r="1.15" />
                        <circle cx="12.8" cy="8" r="1.15" />
                      </svg>
                    </Button>
                    {chatMenuOpen && (
                      <div className="pp-header-menu" role="menu" aria-label="对话操作">
                        <button
                          type="button"
                          role="menuitem"
                          className="pp-header-menu-item"
                          disabled={!canRestart}
                          onClick={() => {
                            setChatMenuOpen(false);
                            void handleRestartChannel();
                          }}
                        >
                          <span className="pp-header-menu-icon" aria-hidden="true">
                            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M2.8 8a5.2 5.2 0 1 0 1.4-3.55L2.8 5.8" />
                              <path d="M2.8 2.8v3h3" />
                            </svg>
                          </span>
                          <span className="pp-header-menu-copy">
                            <span className="pp-header-menu-title">重新开始</span>
                            <span className="pp-header-menu-sub">清空上下文与引擎会话，保留历史记录</span>
                          </span>
                          <span className="pp-header-menu-kbd">/new</span>
                        </button>
                      </div>
                    )}
                  </div>
                </>
              )}
            />
            <div className="pp-chat-layout" data-doc-open={docSidebarOpen || undefined}>
              {/* Minimalist 1:1 Chat Rail: Flat Expert List + Optional Branched Conversations */}
              <aside className="pp-chat-sessions-pane" aria-label="专家与对话列表">
                <div className="pp-chat-sessions-search">
                  <label className="pp-chat-search">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                      <circle cx="7.2" cy="7.2" r="4.6" />
                      <path d="m10.7 10.7 2.8 2.8" />
                    </svg>
                    <input
                      ref={convSearchRef}
                      type="text"
                      value={convQuery}
                      aria-label="搜索专家或对话"
                      placeholder={`搜索 (${macShortcut}K)`}
                      onChange={(e) => setConvQuery(e.target.value)}
                    />
                    {convQuery && (
                      <button type="button" className="pp-chat-search-clear" aria-label="清空搜索"
                        onClick={() => setConvQuery("")}>
                        ×
                      </button>
                    )}
                  </label>
                </div>

                <div className="pp-chat-rail-scroll">
                  <div className="pp-conv-group">
                    <div className="pp-rail-group-head">
                      <span>专家</span>
                      <Button variant="text" size="small" onClick={() => openCreateAgentModal()}>
                        + 新建
                      </Button>
                    </div>
                    {directChatAgents.length === 0 ? (
                      <div className="pp-empty-note" style={{ padding: "12px 8px" }}>未找到匹配的专家</div>
                    ) : (
                      directChatAgents.map((ag) => {
                        const isDirectSelected = isExpertDirectSelected(currentChannel, ag.id);
                        const busyCount = bundle?.activeRunCounts.byAgent[ag.id] ?? 0;
                        const p = providersById.get(ag.runtimeProviderId);
                        const dotState: "busy" | "ready" | "offline" = busyCount > 0 ? "busy" : p?.available ? "ready" : "offline";
                        return (
                          <button
                            key={ag.id}
                            type="button"
                            className="pp-conv-row"
                            aria-current={isDirectSelected ? "true" : undefined}
                            onClick={() => {
                              void ensureDirectChannel(ag);
                            }}
                          >
                            <span className="pp-conv-avatar" data-size="sm" aria-hidden="true">
                              <span>{agentCode(ag)}</span>
                              <span className="pp-conv-dot" data-state={dotState} />
                            </span>
                            <span className="pp-conv-copy">
                              <span className="pp-conv-top">
                                <span className="pp-conv-name">{ag.name}</span>
                              </span>
                              <span className="pp-conv-sub">
                                {ag.description || ag.roleTitle || "智能体"}
                              </span>
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>

                  {topicChannels.length > 0 && (
                    <div className="pp-conv-group">
                      <div className="pp-rail-group-head">
                        <span>独立对话</span>
                        <Button variant="text" size="small" onClick={() => { void handleNewTopic(); }}>
                          + 新建
                        </Button>
                      </div>
                      {topicChannels.map((ch) => {
                        const isSelected = isTopicSelected(currentChannel, ch.id);
                        const chAgent = ch.primaryAgentId ? agentsById.get(ch.primaryAgentId) : undefined;
                        return (
                          <div key={ch.id} className="pp-conv-row-wrap">
                            <button
                              type="button"
                              className="pp-conv-row"
                              aria-current={isSelected ? "true" : undefined}
                              onClick={() => setChannelId(ch.id)}
                            >
                              <span className="pp-conv-avatar" data-size="sm" aria-hidden="true">
                                <span>{chAgent ? agentCode(chAgent) : "AI"}</span>
                              </span>
                              <span className="pp-conv-copy">
                                <span className="pp-conv-top">
                                  <span className="pp-conv-name">{ch.title}</span>
                                </span>
                                <span className="pp-conv-sub">
                                  {chAgent ? `与 ${chAgent.name}` : "独立对话"}
                                </span>
                              </span>
                            </button>
                            <button
                              type="button"
                              className="pp-conv-archive-btn"
                              title="关闭对话"
                              aria-label={`关闭对话 ${ch.title}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleArchiveChannel(ch);
                              }}
                            >
                              ×
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {(activeMatterCount > 0 || inboxPendingCount > 0) && (
                  <div className="pp-rail-matter-foot">
                    <button
                      type="button"
                      className="pp-rail-matter-btn"
                      onClick={() => setSection(inboxPendingCount > 0 ? "inbox" : "tasks")}
                    >
                      <span className="pp-dot" data-state={inboxUrgentCount > 0 ? "warn" : "busy"} />
                      <span className="pp-rail-matter-text">
                        {inboxPendingCount > 0
                          ? `${inboxPendingCount} 项待处理 · ${activeMatterCount} 件进行中`
                          : `${activeMatterCount} 件任务推进中`}
                      </span>
                      <span className="pp-mono">→</span>
                    </button>
                  </div>
                )}
              </aside>

              <div className="pp-chat-main agent-view">

              {pendingApprovals.length > 0 && (() => {
                const topApproval = pendingApprovals[0]!;
                return (
                  <div className="pp-chat-decision-wrap" role="status">
                    <DecisionCard
                      approval={topApproval}
                      agent={agentsById.get(topApproval.agentId)}
                      compact
                      onResolve={(id, status, chosenOptionId, note) => {
                        void resolveApproval(id, status, chosenOptionId, note);
                      }}
                      onOpenMatter={(rootId) => {
                        openMatterXray(rootId, "overview");
                      }}
                    />
                    {pendingApprovals.length > 1 && (
                      <div className="pp-chat-decision-more">
                        <button type="button" className="pp-text-link" onClick={() => setSection("inbox")}>
                          还有 {pendingApprovals.length - 1} 项待处理，前往收件箱查看 →
                        </button>
                      </div>
                    )}
                  </div>
                );
              })()}

              <div className="agent-conversation">
                <div className="agent-history" ref={historyRef} role="region" aria-label="对话记录" tabIndex={0}
                  onScroll={(event) => {
                    const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
                    pinnedToBottom.current = scrollHeight - scrollTop - clientHeight < 52;
                    setShowLatest(!pinnedToBottom.current);
                  }}>
                  <div className="agent-history-inner">
                    {standaloneChannelDocs.length > 0 && (
                      <div className="pp-chat-doc-strip" aria-label="本对话关联的计划与文档">
                        {standaloneChannelDocs.map((doc) => (
                          doc.kind === "plan" ? (
                            <InlinePlanSidebarButton
                              key={doc.id}
                              doc={doc}
                              active={docSidebarOpen && activeDocId === doc.id}
                              onOpen={openDocumentInSidebar}
                            />
                          ) : (
                            <InlineDocAttachmentCard
                              key={doc.id}
                              doc={doc}
                              active={docSidebarOpen && activeDocId === doc.id}
                              onOpen={openDocumentInSidebar}
                            />
                          )
                        ))}
                      </div>
                    )}

                    {!bundle && !error ? (
                      <AgentLoading label="正在连接工作区…" />
                    ) : !hasRuns ? (
                      <div className="agent-empty">
                        <span className="pp-conv-avatar" data-tone={agentTone(primaryAgent ?? secretaryAgent)} aria-hidden="true">
                          <span>{(primaryAgent ?? secretaryAgent) ? agentCode((primaryAgent ?? secretaryAgent)!) : "AI"}</span>
                        </span>
                        <h2>
                          {currentChannel && isTopicChannel(currentChannel)
                            ? currentChannel.title
                            : (primaryAgent?.name ? `与 ${primaryAgent.name} 对话` : (currentChannel?.title ?? "你好，有什么可以帮你？"))}
                        </h2>
                        <p>
                          {primaryAgent?.description || primaryAgent?.roleTitle || "直接提问或交代需求；需要多专家协作时随时转为任务。"}
                        </p>
                        <div className="pp-starter-chips">
                          {starterPrompts.map((prompt) => (
                            <button key={prompt} type="button" className="pp-starter-chip"
                              onClick={() => {
                                updateDraft((prev) => ({
                                  ...prev,
                                  requestId: prev.requestId || crypto.randomUUID(),
                                  text: prompt,
                                }));
                                requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
                              }}>
                              {prompt}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      bundle!.snapshot.runs.map((run: Run) => {
                        const runMessages = bundle!.snapshot.messages.filter((m) => m.runId === run.id);
                        const prompts = runMessages.filter((m) => m.role === "user");
                        const replies = runMessages.filter((m) => m.role === "assistant");
                        const visibleReplies = replies.filter((m) => m.text.trim().length > 0 || (m.attachments?.length ?? 0) > 0);
                        const combinedReplyText = visibleReplies.map((m) => m.text).filter(Boolean).join("\n\n");
                        const runAgent = (run.agentId ? agentsById.get(run.agentId) : undefined) ?? primaryAgent ?? secretaryAgent;
                        const agentProvider = runAgent?.runtimeProviderId ? providersById.get(runAgent.runtimeProviderId) : undefined;
                        const runProvider = (run.runtimeProviderId ? providersById.get(run.runtimeProviderId) : undefined)
                          ?? (run.runtimeKind === "builtin_api" ? providersById.get("builtin-api") : undefined)
                          ?? (agentProvider && (!run.runtimeKind || agentProvider.kind === run.runtimeKind) ? agentProvider : undefined);
                        const runMatters = mattersBySourceRun.get(run.id) ?? [];
                        const runDocs = docsBySourceRun.get(run.id) ?? [];
                        const logs = logsByRun[run.id];
                        const runDurationLabel = formatRunElapsedDuration(run);
                        const hasAssistantTurn = run.status === "running"
                          || visibleReplies.length > 0
                          || (run.thinking?.length ?? 0) > 0
                          || run.tools.length > 0
                          || runMatters.length > 0
                          || runDocs.length > 0
                          || run.status === "failed"
                          || run.status === "stopped"
                          || run.status === "interrupted"
                          || run.artifacts.length > 0
                          || Boolean(run.runtimeKind && run.runtimeKind !== "builtin_api")
                          || (run.cliLogCount ?? 0) > 0;
                        return (
                          <div key={run.id} className="agent-turn pp-paperclip-turn">
                            {prompts.map((msg) => (
                              <article key={msg.id} className="pp-user-msg-wrap" aria-label="你">
                                <div className="pp-chat-user-bubble">
                                  {msg.text && <p className="pp-user-bubble-text">{msg.text}</p>}
                                  {Boolean(msg.attachments?.length) && (
                                    <div className="pp-user-bubble-atts">
                                      {msg.attachments.map((att) => <span key={att.id}>{att.name}</span>)}
                                    </div>
                                  )}
                                </div>
                                <div className="pp-user-foot">
                                  {msg.text.trim() && (
                                    <div className="pp-user-actions">
                                      <button
                                        type="button"
                                        className="pp-msg-action-btn pp-msg-icon-btn"
                                        data-copied={copiedMsgId === msg.id || undefined}
                                        aria-label={copiedMsgId === msg.id ? "已复制" : "复制"}
                                        title={copiedMsgId === msg.id ? "已复制" : "复制"}
                                        onClick={() => { void handleCopyMessage(msg.id, msg.text); }}
                                      >
                                        <CopyActionIcon copied={copiedMsgId === msg.id} />
                                      </button>
                                    </div>
                                  )}
                                  <time className="pp-msg-rel-time">{formatRelativeDay(msg.createdAt)}</time>
                                </div>
                              </article>
                            ))}

                            {hasAssistantTurn && (
                              <div className="agent-reply pp-assistant-turn" aria-label={runAgent?.name ?? "智能体"}>
                                <RunExecutionTrace
                                  run={run}
                                  provider={runProvider}
                                  cliLogs={logs}
                                  finalReplyText={combinedReplyText}
                                  hasVisibleReply={visibleReplies.length > 0}
                                  onLoadLogs={loadRunLogs}
                                  onOpenLink={openExternalLink}
                                  headerLeading={(
                                    <>
                                      <span className="pp-conv-avatar" data-size="xs" data-tone={agentTone(runAgent)} aria-hidden="true">
                                        <span>{runAgent ? agentCode(runAgent) : "AI"}</span>
                                      </span>
                                      <strong className="pp-assistant-name">{runAgent?.name ?? "智能体"}</strong>
                                    </>
                                  )}
                                  headerTrailing={visibleReplies.length === 0 && run.status !== "running" ? (
                                    <div className="pp-msg-meta pp-assistant-head-time">
                                      <time className="pp-msg-rel-time">
                                        {formatRelativeDay(run.updatedAt || run.createdAt)}
                                      </time>
                                      {runDurationLabel && (
                                        <span className="pp-msg-duration">· 耗时 {runDurationLabel}</span>
                                      )}
                                    </div>
                                  ) : undefined}
                                />

                                {visibleReplies.map((msg, replyIdx) => (
                                  <article key={msg.id} className="pp-assistant-msg"
                                    aria-label={runAgent?.name ?? "智能体"}>
                                    <div className="pp-assistant-body">
                                      <AgentMarkdown text={msg.text} incomplete={run.status === "running"}
                                        onOpenLink={openExternalLink} />
                                    </div>
                                    {run.status !== "running" && (
                                      <div className="pp-assistant-foot">
                                        <div className="pp-assistant-actions">
                                          <button
                                            type="button"
                                            className="pp-msg-action-btn pp-msg-icon-btn"
                                            data-copied={copiedMsgId === msg.id || undefined}
                                            aria-label={copiedMsgId === msg.id ? "已复制" : "复制"}
                                            title={copiedMsgId === msg.id ? "已复制" : "复制"}
                                            onClick={() => { void handleCopyMessage(msg.id, msg.text); }}
                                          >
                                            <CopyActionIcon copied={copiedMsgId === msg.id} />
                                          </button>
                                        </div>
                                        <div className="pp-msg-meta">
                                          <time className="pp-msg-rel-time">{formatRelativeDay(msg.createdAt)}</time>
                                          {replyIdx === visibleReplies.length - 1 && runDurationLabel && (
                                            <span className="pp-msg-duration">· 耗时 {runDurationLabel}</span>
                                          )}
                                        </div>
                                      </div>
                                    )}
                                  </article>
                                ))}

                                {/* Inline Paperclip-style Plan Pill & DOC Attachment Cards */}
                                {runDocs.length > 0 && (
                                  <div className="pp-inline-doc-stack">
                                    {runDocs.map((doc) => (
                                      doc.kind === "plan" ? (
                                        <InlinePlanSidebarButton
                                          key={doc.id}
                                          doc={doc}
                                          active={docSidebarOpen && activeDocId === doc.id}
                                          onOpen={openDocumentInSidebar}
                                        />
                                      ) : (
                                        <InlineDocAttachmentCard
                                          key={doc.id}
                                          doc={doc}
                                          active={docSidebarOpen && activeDocId === doc.id}
                                          onOpen={openDocumentInSidebar}
                                        />
                                      )
                                    ))}
                                  </div>
                                )}

                                {/* Inline Top-Level Matter Progress Cards Spawned by Secretary Triage */}
                                {runMatters.map((matter) => {
                                  const owner = agentsById.get(matter.ownerAgentId);
                                  const phaseMeta = MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
                                  const pct = matter.progressTotal > 0
                                    ? Math.round((matter.progressDone / matter.progressTotal) * 100)
                                    : (matter.matterPhase === "completed" ? 100 : 0);
                                  return (
                                    <button
                                      key={matter.task.id}
                                      type="button"
                                      className="pp-inline-matter-card"
                                      onClick={() => openMatterXray(matter.task.id, "overview")}
                                    >
                                      <div className="pp-inline-matter-head">
                                        <span className="pp-conv-avatar" data-size="sm" data-tone={agentTone(owner)} aria-hidden="true">
                                          <span>{owner ? agentCode(owner) : "AI"}</span>
                                        </span>
                                        <div className="pp-inline-matter-copy">
                                          <span className="pp-row-title">{matter.task.title}</span>
                                          <span className="pp-row-sub">
                                            牵头负责人：{owner?.name ?? "智能体"}
                                            {matter.collaboratorIds.length > 0 ? ` · +${matter.collaboratorIds.length} 位协助` : ""}
                                          </span>
                                        </div>
                                        <span className="pp-phase-pill" data-tone={phaseMeta.tone}>
                                          <span className="pp-dot" data-state={phaseMeta.tone === "muted" ? "offline" : phaseMeta.tone} />
                                          <span>{phaseMeta.label}</span>
                                        </span>
                                      </div>
                                      <div className="pp-inline-matter-summary">{matter.bossSummary}</div>
                                      <div className="pp-matter-progress-line">
                                        <div className="pp-progress-bar">
                                          <div className="pp-progress-fill" data-tone={phaseMeta.tone} style={{ width: `${pct}%` }} />
                                        </div>
                                        <span className="pp-mono">{matter.progressDone}/{matter.progressTotal}</span>
                                        <span className="pp-inline-matter-link">查看进度 →</span>
                                      </div>
                                    </button>
                                  );
                                })}

                                {run.artifacts.length > 0 && (
                                  <div className="agent-artifacts">
                                    {run.artifacts.map((art) => (
                                      <AgentArtifactCard key={art.id} artifact={art}
                                        onOpenPreview={() => setChatPreviewArtifact(art)} />
                                    ))}
                                  </div>
                                )}

                                {run.status === "failed" && (
                                  <div className="agent-run-outcome"><AgentRunError error={run.error} /></div>
                                )}
                                {(run.status === "stopped" || run.status === "interrupted")
                                  && visibleReplies.length === 0
                                  && run.error?.trim() && (
                                  <div className="agent-run-outcome" role="status">
                                    {run.error.trim()}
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

              <AgentComposer
                composer={composerRef}
                draft={activeDraft}
                onDraftChange={updateDraft}
                mentionAgents={activeAgents}
                label="消息"
                placeholder={`给 ${primaryAgent?.name ?? "智能体"} 发消息、交代任务，或拖入文件 / 粘贴图片…`}
                pending={sending}
                available={Boolean(bundle && currentChannel && !sending && !runningRun && !restarting)}
                notice={error || undefined}
                showStop={Boolean(runningRun)}
                onSubmit={handleComposerSubmit}
                onOpenTask={() => setSection("tasks")}
                onOpenMessage={() => {}}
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

              {docSidebarOpen && (
                <DocumentSidebar
                  documents={channelDocs}
                  activeDocId={activeDocId}
                  agentsById={agentsById}
                  defaultChannelId={currentChannel?.id ?? DEFAULT_SECRETARY_CHANNEL_ID}
                  onSelectDoc={setActiveDocId}
                  onClose={() => setDocSidebarVisible(false)}
                  onDocumentChanged={async (saved) => {
                    setActiveDocId(saved.id);
                    await loadBundle();
                  }}
                  onOpenLink={openExternalLink}
                />
              )}
            </div>
          </div>
        )}
        </DeskHeaderProvider>
      </main>
      </div>

      {/* Artifact Preview Modal from Chat */}
      {chatPreviewArtifact && (
        <Modal open className="agent-form-modal" title={chatPreviewArtifact.name}
          onCancel={() => setChatPreviewArtifact(null)}
          actions={<Button variant="filled" onClick={() => setChatPreviewArtifact(null)}>关闭</Button>}>
          <AgentArtifactPreview artifact={chatPreviewArtifact} onOpenLink={openExternalLink} />
        </Modal>
      )}

      {/* Agent Create / Edit Modal (Flat User-Defined Bot + Collapsible Advanced Settings) */}
      {modal === "agent" && (
        <Modal
          open
          className="agent-form-modal"
          title={editingAgentId ? `编辑专家 · ${agentName || "未命名"}` : "新建专家"}
          description="自由定义智能体的名称、专长简介、使用引擎与提示词；系统自动指派任务时会依据这里的专长描述匹配。"
          onCancel={() => { setModal(null); setEditingAgentId(null); }}
          actions={(
            <>
              <Button variant="text" onClick={() => { setModal(null); setEditingAgentId(null); }}>取消</Button>
              <Button variant="filled" className="agent-modal-primary"
                disabled={!agentName.trim()}
                onClick={() => { void submitAgentForm(); }}>
                {editingAgentId ? "保存设定" : "创建专家"}
              </Button>
            </>
          )}
        >
          <form className="agent-modal-form" onSubmit={(e) => { void submitAgentForm(e); }}>
            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="agent-name">名称</label>
                <TextField id="agent-name" required autoFocus value={agentName} placeholder="自由起名，如：幕僚长、大管家、代码搭档…"
                  onChange={(e) => setAgentName(e.target.value)} />
              </div>
              <div className="agent-modal-field">
                <label htmlFor="agent-role-title">角色定位（可选）</label>
                <TextField id="agent-role-title" value={agentRoleTitle} placeholder="例如：Chief of Staff / 前端研发 / 文案策划"
                  onChange={(e) => setAgentRoleTitle(e.target.value)} />
              </div>
            </div>

            <div className="agent-modal-field">
              <label htmlFor="agent-desc">专长与职责简介</label>
              <TextField id="agent-desc" value={agentDesc} placeholder="说明这位专家擅长做什么，派单不指定对象时系统会据此自动匹配负责人"
                onChange={(e) => setAgentDesc(e.target.value)} />
            </div>

            <div className="agent-modal-field">
              <div className="pp-field-label-row">
                <label htmlFor="agent-provider">使用引擎</label>
                <button
                  type="button"
                  className="pp-text-link"
                  disabled={probing}
                  onClick={() => { void handleDiscoverCli(); }}
                >
                  {probing ? "扫描中…" : "刷新本机 CLI"}
                </button>
              </div>
              <CapsuleSelect id="agent-provider" className="agent-modal-select" variant="compact"
                selectedLabel={selectedProvider ? `${selectedProvider.name}${selectedProvider.available ? "" : " (未检测到)"}` : "选择引擎"}
                value={agentProviderId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  if (nextId !== agentProviderId) {
                    setAgentProviderId(nextId);
                    setAgentCliModel("");
                  }
                }}>
                {(bundle?.providers ?? []).map((p) => (
                  <option key={p.id} value={p.id}>{p.name}{p.available ? "" : " (未检测到)"}</option>
                ))}
              </CapsuleSelect>
            </div>
            {selectedProvider && (
              <div className="agent-modal-field">
                <label>使用模型</label>
                <RuntimeModelSelect
                  provider={selectedProvider}
                  value={agentCliModel}
                  aiSettings={agentFormAiSettings}
                  onChange={setAgentCliModel}
                />
              </div>
            )}
            {cliFeedback && (
              <div className="pp-feedback-banner" data-tone={cliFeedback.tone}>
                {cliFeedback.text}
              </div>
            )}

            <div className="agent-modal-field">
              <label htmlFor="agent-prompt">专属角色提示词</label>
              <textarea id="agent-prompt" className="keyline-input agent-modal-textarea" rows={3}
                value={agentPrompt} placeholder="定义该专家的身份、专业边界与输出规范…"
                onChange={(e) => setAgentPrompt(e.target.value)} />
            </div>

            <details className="pp-xray-disclosure">
              <summary>高级选项（工作目录 · 隔离策略 · 右键呼出）</summary>
              <div className="pp-xray-body" style={{ gap: 10 }}>
                <div className="agent-modal-grid">
                  <div className="agent-modal-field">
                    <label htmlFor="agent-policy">工作区隔离</label>
                    <CapsuleSelect id="agent-policy" className="agent-modal-select" variant="compact"
                      selectedLabel={WORKSPACE_POLICY_LABELS[agentPolicy]}
                      value={agentPolicy === "git_worktree" ? "isolated_dir" : agentPolicy}
                      onChange={(e) => setAgentPolicy(e.target.value as WorkspacePolicy)}>
                      <option value="isolated_dir">{WORKSPACE_POLICY_LABELS.isolated_dir}</option>
                      <option value="shared">{WORKSPACE_POLICY_LABELS.shared}</option>
                    </CapsuleSelect>
                  </div>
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
                </div>

                <div className="agent-modal-field">
                  <label htmlFor="agent-cwd">默认工作目录（可选）</label>
                  <TextField id="agent-cwd" value={agentCwd} placeholder="/path/to/workspace"
                    onChange={(e) => setAgentCwd(e.target.value)} />
                </div>

                <div className="agent-modal-field">
                  <label>右键菜单呼出规则（可选）</label>
                  <div className="pp-rule-checks">
                    <label className="pp-rule-check">
                      <input className="keyline-checkbox" type="checkbox" checked={ruleEnabled} onChange={(e) => setRuleEnabled(e.target.checked)} />
                      <span>启用右键呼出</span>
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
                      <label htmlFor="rule-action-label">快捷动作说明</label>
                      <TextField id="rule-action-label" value={ruleActionLabel} placeholder="例如：分析代码 / 排查报错"
                        onChange={(e) => setRuleActionLabel(e.target.value)} />
                    </div>
                    <div className="agent-modal-field">
                      <label htmlFor="rule-prompt">提示模板（{"{{input}}"}）</label>
                      <TextField id="rule-prompt" value={rulePromptTemplate} placeholder="请处理以下内容：\n\n{{input}}"
                        onChange={(e) => setRulePromptTemplate(e.target.value)} />
                    </div>
                  </div>
                )}
              </div>
            </details>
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
                <label htmlFor="goal-owner">负责专家</label>
                <CapsuleSelect id="goal-owner" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedGoalOwner ? selectedGoalOwner.name : "选择负责人"}
                  value={goalOwnerId}
                  onChange={(e) => setGoalOwnerId(e.target.value)}>
                  {(bundle?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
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

      {/* Matter Create Modal */}
      {modal === "task" && (
        <Modal open className="agent-form-modal"
          title="新建任务"
          description="可指定一位专家负责，或留空由系统根据任务内容自动判断最合适的负责人；负责人会自行决定何时叫其他专家协作。"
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
              <TextField id="task-title" required autoFocus value={taskTitle} placeholder="例如：梳理竞品对比并产出汇报大纲"
                onChange={(e) => setTaskTitle(e.target.value)} />
            </div>
            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="task-assignee">负责人（可选）</label>
                <CapsuleSelect id="task-assignee" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedTaskAssignee ? selectedTaskAssignee.name : "自动判断（按专长匹配）"}
                  value={taskAssigneeId}
                  onChange={(e) => setTaskAssigneeId(e.target.value)}>
                  <option value="">自动判断（按专长匹配）</option>
                  {(bundle?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </CapsuleSelect>
              </div>
              <div className="agent-modal-field">
                <label htmlFor="task-reviewer">独立审校（可选）</label>
                <CapsuleSelect id="task-reviewer" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedTaskReviewer ? selectedTaskReviewer.name : "无"}
                  value={taskReviewerId}
                  onChange={(e) => setTaskReviewerId(e.target.value)}>
                  <option value="">无</option>
                  {(bundle?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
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
                <label htmlFor="task-dep">前置依赖（可选）</label>
                <CapsuleSelect id="task-dep" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedTaskDep ? selectedTaskDep.title : "无前置依赖"}
                  value={taskDepId}
                  onChange={(e) => setTaskDepId(e.target.value)}>
                  <option value="">无前置依赖</option>
                  {matters.map((m) => <option key={m.task.id} value={m.task.id}>{m.task.title}</option>)}
                </CapsuleSelect>
              </div>
            </div>
            <div className="agent-modal-field">
              <label htmlFor="task-text">需求说明与期望结果</label>
              <textarea id="task-text" className="keyline-input agent-modal-textarea" rows={4}
                required value={taskText} placeholder="说明目标背景、交付标准与注意事项，细节由牵头负责人统筹拆解…"
                onChange={(e) => setTaskText(e.target.value)} />
            </div>
          </form>
        </Modal>
      )}

      {/* Scheduled Task Modal */}
      {modal === "schedule" && (
        <Modal open className="agent-form-modal"
          title="新建定时任务"
          description="按周期自动唤醒指定专家执行例行任务，结果自动汇总到任务与收件箱。"
          onCancel={() => setModal(null)}
          actions={(
            <>
              <Button variant="text" onClick={() => setModal(null)}>取消</Button>
              <Button variant="filled" className="agent-modal-primary"
                disabled={!schedTitle.trim() || !schedText.trim()}
                onClick={() => { void submitScheduleForm(); }}>
                创建定时任务
              </Button>
            </>
          )}>
          <form className="agent-modal-form" onSubmit={(e) => { void submitScheduleForm(e); }}>
            <div className="agent-modal-field">
              <label htmlFor="sched-title">任务名称</label>
              <TextField id="sched-title" required autoFocus value={schedTitle} placeholder="例如：每日项目进度与日志汇总"
                onChange={(e) => setSchedTitle(e.target.value)} />
            </div>
            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="sched-agent">执行专家</label>
                <CapsuleSelect id="sched-agent" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedSchedAgent ? selectedSchedAgent.name : "选择专家"}
                  value={schedAgentId}
                  onChange={(e) => setSchedAgentId(e.target.value)}>
                  {(bundle?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </CapsuleSelect>
              </div>
              <div className="agent-modal-field">
                <label htmlFor="sched-cadence">执行周期</label>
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
              <label htmlFor="sched-text">任务指令</label>
              <textarea id="sched-text" className="keyline-input agent-modal-textarea" rows={3}
                required value={schedText} placeholder="说明每次定时运行需要完成与汇总什么内容…"
                onChange={(e) => setSchedText(e.target.value)} />
            </div>
          </form>
        </Modal>
      )}

      <OrgEditModal
        open={Boolean(editingOrg)}
        organization={editingOrg}
        onClose={() => setEditingOrg(null)}
        onSave={handleSaveOrgEdit}
        onDelete={handleDeleteOrg}
        onOpenWorkspaceDir={(path) => {
          void invoke("agent_open_org_dir", { path }).catch((failure) => setError(errorText(failure)));
        }}
      />
    </div>
  );
}
