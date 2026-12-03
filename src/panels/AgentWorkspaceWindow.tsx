import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type FormEvent,
} from "react";
import {
  Button, CapsuleSelect, Modal, TextField, Tooltip,
} from "../../packages/ui/index.js";
import type {
  ActivityFeedItem, AgentContextResource, AgentMemoryMode, AgentProfile, ApprovalRequest, Artifact,
  BackgroundTask, Channel, ExtensionHandoff, GoalRecord, GoalStatus, InboxItem, LightBrainConfig,
  MailboxMessage, MatterDocument, MatterSummary, MatterXray,
  Run, RuntimeProviderRecord, Snapshot, TaskSchedule, ToolRegistryRecord, WorkspacePolicy,
} from "../../packages/agent/protocol.ts";
import { RESOURCE_LABELS } from "../shared/agent-context-routing";
import { emptyAgentDraft, type AgentDraft, type AgentDraftAttachment } from "./agent-draft";
import { AgentArtifactCard, AgentArtifactPreview } from "./AgentArtifactPreview";
import { AgentComposer, MAX_ATTACHMENT_BYTES, type DraftUpdate } from "./AgentComposer";
import { AgentLoading } from "./AgentLoading";
import { AgentMarkdown } from "./AgentMarkdown";
import { AgentRunError } from "./AgentRunError";
import {
  agentCode, agentTone, DecisionCard, GoalsTasksView, MATTER_PHASE_META, SettingsView, TeamOrgView,
  type CapabilityItem, type CliLogEntry, type SettingsPageId,
} from "./PaperclipViews";
import { MatterXrayView, type XrayTab } from "./MatterXrayView";
import { ToolsCenterView } from "./ToolsCenterView";
import {
  DocumentSidebar, formatRelativeDay, InlineDocAttachmentCard, InlinePlanSidebarButton,
} from "./DocumentSidebar";
import { InboxView } from "./InboxView";
import "./agent-workspace.css";
import "./paperclip-desk.css";

export type DeskSection = "chat" | "inbox" | "tasks" | "team" | "capabilities" | "settings";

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
  tools?: ToolRegistryRecord[];
  documents?: MatterDocument[];
  inbox?: InboxItem[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  snapshot: Snapshot;
}

interface WorkspaceOpenTarget {
  section?: DeskSection | "dashboard";
  settingsPage?: SettingsPageId;
  channelId?: string;
  agentId?: string;
  taskId?: string;
  toolId?: string;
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

const DEFAULT_SECRETARY_CHANNEL_ID = "channel:secretary";
const DEFAULT_CHANNEL = DEFAULT_SECRETARY_CHANNEL_ID;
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
  if (raw === "inbox" || raw === "tasks" || raw === "chat" || raw === "team" || raw === "capabilities" || raw === "settings") {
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

function starterPromptsFor(channel?: Channel, agent?: AgentProfile): string[] {
  if (agent?.isSecretary) {
    return [
      "把这个需求拆成执行方案，交给合适的专家推进",
      "帮我整理一份本周重点汇报大纲并做质量审校",
      "快速帮我总结一段资料的核心结论与下一步建议",
    ];
  }
  if (channel?.kind === "team") {
    return [
      "帮我把这个目标拆分成明确分工和步骤",
      "汇总当前进展，并标出需要注意的风险",
      "协同排查一个复杂问题并给出可执行方案",
    ];
  }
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

function TeamAvatarIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="5.8" cy="6" r="2" />
      <circle cx="10.8" cy="6.6" r="1.6" />
      <path d="M2.5 12.6c.4-1.8 1.6-2.8 3.3-2.8s2.9 1 3.3 2.8" />
      <path d="M9.6 12.6c.3-1.2 1-2 2.1-2 1 0 1.6.7 1.8 2" />
    </svg>
  );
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
    case "capabilities":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M7.5 3.2v3.6m5-3.6v3.6M5 6.8h10v2.6a5 5 0 0 1-10 0V6.8ZM10 14.4v2.6" />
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
  const [settingsPage, setSettingsPage] = useState<SettingsPageId>("shortcuts");
  const convSearchRef = useRef<HTMLInputElement | null>(null);
  const [convQuery, setConvQuery] = useState("");
  const [bundle, setBundle] = useState<WorkspaceBundle | null>(null);
  const [capabilities, setCapabilities] = useState<CapabilityItem[]>([]);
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
  const [xrayByMatter, setXrayByMatter] = useState<Record<string, MatterXray>>({});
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
  const [initialToolId, setInitialToolId] = useState<string | null>(null);
  const [docSidebarOpen, setDocSidebarOpen] = useState<boolean>(() => {
    try { return localStorage.getItem("keyline.paperclip.docSidebar") === "1"; } catch { return false; }
  });
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);

  const setDocSidebarVisible = useCallback((open: boolean) => {
    setDocSidebarOpen(open);
    try { localStorage.setItem("keyline.paperclip.docSidebar", open ? "1" : "0"); } catch { /* ignore */ }
  }, []);

  const openDocumentInSidebar = useCallback((doc: MatterDocument) => {
    setActiveDocId(doc.id);
    setDocSidebarVisible(true);
  }, [setDocSidebarVisible]);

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
  const secretaryAgent = useMemo(
    () => (bundle?.secretaryAgentId ? agentsById.get(bundle.secretaryAgentId) : undefined)
      ?? bundle?.agents.find((a) => a.isSecretary)
      ?? bundle?.agents[0],
    [bundle, agentsById],
  );
  const runningRun = bundle?.snapshot.runs.find((r) => r.status === "running");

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
        setXrayMatterId(target.taskId);
        setXrayInitialTab("overview");
        setSection("tasks");
        return;
      }
      if (target.toolId) {
        setInitialToolId(target.toolId);
        setSection("capabilities");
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

  const loadRunLogs = async (runId: string) => {
    try {
      const entries = await workspaceRpc<CliLogEntry[]>("run_logs", { runId, limit: 200 });
      setLogsByRun((prev) => ({ ...prev, [runId]: entries }));
    } catch (failure) {
      setError(errorText(failure));
    }
  };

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

  const handleNewSecretaryTopic = async () => {
    try {
      const created = await workspaceRpc<Channel>("secretary_topic_create", {});
      setChannelId(created.id);
      setSection("chat");
      await loadBundle(created.id);
      requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleSetSecretary = async (agentId: string) => {
    try {
      await workspaceRpc<AgentProfile>("agent_set_secretary", { agentId });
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
      const created = await workspaceRpc<MatterSummary>("matter_create", {
        requestId: crypto.randomUUID(),
        title: taskTitle.trim(),
        text: taskText.trim(),
        channelId: currentChannel?.id ?? DEFAULT_CHANNEL,
        ...(taskAssigneeId ? { ownerAgentId: taskAssigneeId } : {}),
        ...(taskReviewerId ? { reviewerAgentId: taskReviewerId } : {}),
        ...(taskGoalId ? { goalId: taskGoalId } : {}),
      });
      if (taskDepId) {
        await workspaceRpc("task_dependency_add", { taskId: created.task.id, dependsOnTaskId: taskDepId });
      }
      setModal(null);
      setSelectedTaskId(created.task.id);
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

  // --- Capability & Micro-Tool Actions ---

  const handleToggleCapability = async (id: string, enabled: boolean) => {
    try {
      await invoke("set_extension_enabled", { id, enabled });
      await loadCapabilities();
      await workspaceRpc("tool_set_enabled", { id, enabled }).catch(() => {});
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleToggleRegistryTool = async (id: string, enabled: boolean) => {
    try {
      await workspaceRpc("tool_set_enabled", { id, enabled });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleToggleShowInLauncher = async (id: string, showInLauncher: boolean) => {
    try {
      await workspaceRpc("tool_set_launcher", { id, showInLauncher });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleDeleteTool = async (id: string) => {
    try {
      await workspaceRpc("tool_delete", { id });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleToggleAgentCapability = async (agent: AgentProfile, extId: string, grant: boolean) => {
    const allIds = [...new Set([...capabilities.map((c) => c.id), ...(bundle?.tools ?? []).map((t) => t.id)])];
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
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleImportMicroTool = async () => {
    try {
      const sourceDir = await invoke<string | null>("agent_pick_directory", {
        title: "选择微工具包文件夹（需包含 manifest.json）",
      });
      if (!sourceDir) return;
      const imported = await workspaceRpc<ToolRegistryRecord>("tool_import_package", { sourceDir });
      await loadBundle();
      setInitialToolId(imported.id);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const normalizedQuery = convQuery.trim().toLowerCase();
  const teamAndTopicChannels = useMemo(() => {
    const all = (bundle?.channels ?? []).filter((ch) => {
      if (ch.id === DEFAULT_SECRETARY_CHANNEL_ID) return true;
      if (ch.kind === "team") return true;
      if (ch.id.startsWith("channel:sec:")) return true;
      if (ch.id === "channel:general" && (ch.lastActivityAt > ch.createdAt || ch.id === channelId)) return true;
      return false;
    });
    all.sort((a, b) => {
      if (a.id === DEFAULT_SECRETARY_CHANNEL_ID) return -1;
      if (b.id === DEFAULT_SECRETARY_CHANNEL_ID) return 1;
      if (a.kind !== b.kind) return a.kind === "team" ? -1 : 1;
      return b.lastActivityAt - a.lastActivityAt;
    });
    if (!normalizedQuery) return all;
    return all.filter((ch) =>
      `${ch.title} ${ch.description ?? ""}`.toLowerCase().includes(normalizedQuery),
    );
  }, [bundle?.channels, channelId, normalizedQuery]);

  const directChatAgents = useMemo(() => {
    const list = (bundle?.agents ?? []).filter((a) => !a.archived);
    if (!normalizedQuery) return list;
    return list.filter((a) =>
      `${a.name} ${a.slug} ${a.roleTitle ?? ""} ${a.description}`.toLowerCase().includes(normalizedQuery),
    );
  }, [bundle?.agents, normalizedQuery]);

  const recentTopMatters = useMemo(() => matters.slice(0, 6), [matters]);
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

  const handleSaveReplyAsDoc = useCallback(async (runId: string, text: string) => {
    if (!text.trim()) return;
    const firstHeading = text.split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "方案文档";
    const looksLikePlan = /计划|方案|步骤|plan|roadmap|里程碑/i.test(firstHeading);
    try {
      const saved = await workspaceRpc<MatterDocument>("doc_upsert", {
        channelId: currentChannel?.id ?? DEFAULT_SECRETARY_CHANNEL_ID,
        docKey: looksLikePlan ? "plan" : `note-${runId.slice(0, 8)}.md`,
        title: looksLikePlan ? firstHeading.slice(0, 48) : `${firstHeading.slice(0, 36)}.md`,
        kind: looksLikePlan ? "plan" : "doc",
        content: text,
        sourceRunId: runId,
        authorType: "user",
        summary: "从秘书回复沉淀到侧栏文档",
      });
      await loadBundle();
      openDocumentInSidebar(saved);
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [currentChannel?.id, loadBundle, openDocumentInSidebar]);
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
  const hasRuns = Boolean(bundle?.snapshot.runs.length);
  const canRestart = Boolean(currentChannel && hasRuns && !sending && !restarting && !runningRun);
  const starterPrompts = useMemo(
    () => starterPromptsFor(currentChannel, primaryAgent ?? secretaryAgent),
    [currentChannel, primaryAgent, secretaryAgent],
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
        setSection("tasks");
      } else if (key === "2") {
        event.preventDefault();
        setSection("inbox");
      } else if (key === "3") {
        event.preventDefault();
        setSection("chat");
      } else if (key === "4") {
        event.preventDefault();
        setSection("capabilities");
      } else if (key === "5") {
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
  }, [modal, setSection]);

  const macShortcut = navigator.platform.toLowerCase().includes("mac") ? "⌘" : "Ctrl+";

  return (
    <div className="pp-desk">
      {/* Frameless Native Liquid Glass App Sidebar (Traffic Lights + Primary Nav + Settings) */}
      <aside className="pp-sidebar" aria-label="Keyline 主导航">
        <div className="pp-sidebar-head">
          <div className="pp-header-drag" data-tauri-drag-region aria-hidden="true" />
        </div>

        {/* Paperclip-Aligned Primary App Navigation (+ New Task / Tasks / Inbox / Chat / Tools / Team + Top-Level Recents) */}
        <div className="pp-sidebar-cta-wrap">
          <button
            type="button"
            className="pp-sidebar-new-task-btn"
            title="新建顶层任务"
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
            aria-current={section === "tasks" ? "page" : undefined}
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
            aria-current={section === "inbox" ? "page" : undefined}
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
            title={`对话与专家 (${macShortcut}3)`}
            aria-current={section === "chat" ? "page" : undefined}
            onClick={() => setSection("chat")}
          >
            <NavIcon kind="chat" />
            <span className="pp-nav-label">对话</span>
          </button>

          <button
            type="button"
            className="pp-nav-item"
            title={`小工具中心 (${macShortcut}4)`}
            aria-current={section === "capabilities" ? "page" : undefined}
            onClick={() => setSection("capabilities")}
          >
            <NavIcon kind="capabilities" />
            <span className="pp-nav-label">工具</span>
          </button>

          <button
            type="button"
            className="pp-nav-item"
            title={`组织与专家 (${macShortcut}5)`}
            aria-current={section === "team" ? "page" : undefined}
            onClick={() => setSection("team")}
          >
            <NavIcon kind="team" />
            <span className="pp-nav-label">团队</span>
          </button>
        </nav>

        {/* Top-Level RECENTS Only (Strictly ZERO flattened subtasks!) */}
        {recentTopMatters.length > 0 && (
          <div className="pp-sidebar-recents" aria-label="最近任务（仅顶层）">
            <div className="pp-sidebar-recents-head">最近</div>
            <div className="pp-sidebar-recents-list">
              {recentTopMatters.map((matter) => {
                const phaseMeta = MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
                const isActive = section === "tasks" && xrayMatterId === matter.task.id;
                return (
                  <button
                    key={matter.task.id}
                    type="button"
                    className="pp-recent-item"
                    aria-current={isActive ? "page" : undefined}
                    title={`${matter.task.title} (${phaseMeta.label})`}
                    onClick={() => openMatterXray(matter.task.id, "overview")}
                  >
                    <span
                      className="pp-dot"
                      data-state={phaseMeta.tone === "muted" ? "offline" : phaseMeta.tone}
                      aria-hidden="true"
                    />
                    <span className="pp-recent-title">{matter.task.title}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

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

      {/* Main Content Stage */}
      <main className="pp-main">
        {section === "inbox" && (
          <InboxView
            pendingItems={inboxItems}
            agents={bundle?.agents ?? []}
            onRefresh={() => loadBundle()}
            onResolveApproval={(id, status, chosenOptionId, note) => resolveApproval(id, status, chosenOptionId, note)}
            onOpenMatter={(rootTaskId) => openMatterXray(rootTaskId, "overview")}
            onOpenLink={openExternalLink}
          />
        )}

        {section === "tasks" && xrayMatterId && (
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

        {section === "tasks" && !xrayMatterId && (
          <GoalsTasksView
            goals={bundle?.goals ?? []}
            matters={matters}
            agents={bundle?.agents ?? []}
            providers={bundle?.providers ?? []}
            approvals={pendingApprovals}
            activity={bundle?.activity ?? []}
            probing={probing}
            selectedTaskId={selectedTaskId}
            xrayByMatter={xrayByMatter}
            onSelectTask={setSelectedTaskId}
            onOpenMatterXray={openMatterXray}
            onLoadXray={(rootTaskId) => { void loadMatterXray(rootTaskId); }}
            onDiscoverCli={() => { void handleDiscoverCli(); }}
            onResolveApproval={(id, status, chosenOptionId, note) => {
              void resolveApproval(id, status, chosenOptionId, note);
            }}
            onInstructMatter={handleInstructMatter}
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
            onSetSecretary={(agentId) => { void handleSetSecretary(agentId); }}
            onOpenAgentChat={(agentId) => {
              const ag = agentsById.get(agentId);
              if (ag?.isSecretary) {
                setChannelId(DEFAULT_SECRETARY_CHANNEL_ID);
                setSection("chat");
              } else if (ag) {
                void ensureDirectChannel(ag).then(() => setSection("chat"));
              }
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
          <ToolsCenterView
            tools={bundle?.tools ?? []}
            capabilities={capabilities}
            agents={bundle?.agents ?? []}
            initialToolId={initialToolId}
            onRefreshTools={() => loadBundle()}
            onToggleBuiltinEnabled={(id, enabled) => handleToggleCapability(id, enabled)}
            onToggleRegistryEnabled={(id, enabled) => handleToggleRegistryTool(id, enabled)}
            onToggleShowInLauncher={(id, showInLauncher) => handleToggleShowInLauncher(id, showInLauncher)}
            onToggleAgentAccess={(agent, toolId, grant) => handleToggleAgentCapability(agent, toolId, grant)}
            onDeleteTool={(id) => handleDeleteTool(id)}
            onImportExtension={() => handleImportCapability()}
            onImportMicroTool={() => handleImportMicroTool()}
            onOpenLink={openExternalLink}
          />
        )}

        {section === "settings" && (
          <SettingsView page={settingsPage} onChangePage={setSettingsPage} />
        )}

        {section === "chat" && (
          <div className="pp-view-shell">
            <div className="pp-chat-layout" data-doc-open={docSidebarOpen || undefined}>
              {/* Paperclip-Aligned Chat Rail: Conversations, Teams & Direct Agents */}
              <aside className="pp-chat-sessions-pane" aria-label="对话与专家列表">
                <div className="pp-chat-sessions-search">
                  <div className="pp-header-drag" data-tauri-drag-region aria-hidden="true" />
                  <label className="pp-chat-search">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                      <circle cx="7.2" cy="7.2" r="4.6" />
                      <path d="m10.7 10.7 2.8 2.8" />
                    </svg>
                    <input
                      ref={convSearchRef}
                      type="text"
                      value={convQuery}
                      aria-label="搜索对话或专家"
                      placeholder={`搜索对话或专家 (${macShortcut}K)`}
                      onChange={(e) => setConvQuery(e.target.value)}
                    />
                    {convQuery && (
                      <button type="button" className="pp-chat-search-clear" aria-label="清空搜索"
                        onClick={() => setConvQuery("")}>
                        ×
                      </button>
                    )}
                  </label>
                  <Button variant="glass" iconOnly aria-label="开启新话题" title="开启新话题"
                    onClick={() => { void handleNewSecretaryTopic(); }}>
                    +
                  </Button>
                </div>

                <div className="pp-chat-rail-scroll">
                  <div className="pp-conv-group">
                    <div className="pp-rail-group-head">
                      <span>对话与群组</span>
                      <div style={{ display: "flex", gap: 4 }}>
                        <Button variant="text" size="small" onClick={() => setModal("team")}>
                          + 群组
                        </Button>
                        <Button variant="text" size="small" onClick={() => { void handleNewSecretaryTopic(); }}>
                          + 话题
                        </Button>
                      </div>
                    </div>
                    {teamAndTopicChannels.length === 0 ? (
                      <div className="pp-empty-note">未找到匹配的对话</div>
                    ) : (
                      teamAndTopicChannels.map((ch) => {
                        const isSelected = ch.id === currentChannel?.id;
                        const isDefaultSec = ch.id === DEFAULT_SECRETARY_CHANNEL_ID;
                        const isTeam = ch.kind === "team";
                        const isLegacy = ch.id === "channel:general";
                        const chAgent = ch.primaryAgentId ? agentsById.get(ch.primaryAgentId) : secretaryAgent;
                        return (
                          <button
                            key={ch.id}
                            type="button"
                            className="pp-conv-row"
                            aria-current={isSelected ? "true" : undefined}
                            onClick={() => setChannelId(ch.id)}
                          >
                            {isTeam ? (
                              <span className="pp-conv-avatar" data-size="sm" data-tone="team" aria-hidden="true">
                                <TeamAvatarIcon />
                              </span>
                            ) : (
                              <span
                                className="pp-conv-avatar"
                                data-size="sm"
                                data-tone={isLegacy ? "general" : agentTone(chAgent)}
                                aria-hidden="true"
                              >
                                <span>{isLegacy ? "AI" : (chAgent ? agentCode(chAgent) : "PM")}</span>
                              </span>
                            )}
                            <span className="pp-conv-copy">
                              <span className="pp-conv-top">
                                <span className="pp-conv-name">
                                  {isDefaultSec ? (chAgent?.name || "总控") : (isLegacy ? "通用助手" : ch.title)}
                                </span>
                                {isDefaultSec && <span className="pp-conv-meta">默认</span>}
                                {isTeam && <span className="pp-conv-meta">{ch.members?.length ?? 1}人</span>}
                              </span>
                              <span className="pp-conv-sub">
                                {isTeam
                                  ? (ch.description || "多专家协作群组")
                                  : isDefaultSec
                                    ? `${chAgent?.roleTitle || "Chief of Staff"} · 可分流派单`
                                    : (ch.description || "专题对话")}
                              </span>
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>

                  <div className="pp-conv-group">
                    <div className="pp-rail-group-head">
                      <span>专家直连 ({directChatAgents.length})</span>
                      <Button variant="text" size="small" onClick={() => openCreateAgentModal()}>
                        + 招募
                      </Button>
                    </div>
                    {directChatAgents.map((ag) => {
                      const isDirectSelected = currentChannel?.kind === "direct"
                        && currentChannel.id !== DEFAULT_SECRETARY_CHANNEL_ID
                        && currentChannel.primaryAgentId === ag.id;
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
                            if (ag.isSecretary) {
                              setChannelId(DEFAULT_SECRETARY_CHANNEL_ID);
                            } else {
                              void ensureDirectChannel(ag);
                            }
                          }}
                        >
                          <span className="pp-conv-avatar" data-size="sm" data-tone={agentTone(ag)} aria-hidden="true">
                            <span>{agentCode(ag)}</span>
                            <span className="pp-conv-dot" data-state={dotState} />
                          </span>
                          <span className="pp-conv-copy">
                            <span className="pp-conv-top">
                              <span className="pp-conv-name">{ag.name}</span>
                              <span className="pp-conv-meta">@{ag.slug}</span>
                            </span>
                            <span className="pp-conv-sub">
                              {ag.roleTitle || ag.description}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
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
                <header className="pp-pane-head">
                  <div className="pp-header-drag" data-tauri-drag-region aria-hidden="true" />
                  <div className="pp-chat-head-lead">
                    {currentChannel?.kind === "team" ? (
                      <span className="pp-conv-avatar" data-size="sm" data-tone="team" aria-hidden="true">
                        <TeamAvatarIcon />
                      </span>
                    ) : (
                      <span className="pp-conv-avatar" data-size="sm" data-tone={agentTone(primaryAgent ?? secretaryAgent)} aria-hidden="true">
                        <span>{(primaryAgent ?? secretaryAgent) ? agentCode((primaryAgent ?? secretaryAgent)!) : "PM"}</span>
                        {primaryAgentDotState !== "ready" && <span className="pp-conv-dot" data-state={primaryAgentDotState} />}
                      </span>
                    )}
                    <div className="pp-pane-head-copy">
                      <h2 className="pp-pane-head-title" style={{ display: "flex", alignItems: "center", gap: 7 }}>
                        <span>
                          {currentChannel?.kind === "team"
                            ? currentChannel.title
                            : (primaryAgent?.name ?? currentChannel?.title ?? "总控")}
                        </span>
                        {primaryAgent?.isSecretary && (
                          <span className="pp-secretary-pill">Chief of Staff</span>
                        )}
                      </h2>
                      <p className="pp-pane-head-sub">
                        {currentChannel?.kind === "team"
                          ? `协作群组 · ${currentChannel.members?.length ?? 1} 位成员`
                          : `${primaryAgent?.roleTitle || primaryAgent?.description || "AI 成员"}${primaryProvider && primaryProvider.kind !== "builtin_api" ? ` · ${primaryProvider.name}` : ""}`}
                      </p>
                    </div>
                  </div>
                  <div className="pp-pane-head-actions">
                    <Button
                      variant="glass"
                      aria-pressed={docSidebarOpen}
                      onClick={() => setDocSidebarVisible(!docSidebarOpen)}
                    >
                      {docSidebarOpen
                        ? "收起文档"
                        : channelDocs.length > 0
                          ? `计划与文档 (${channelDocs.length})`
                          : "计划侧栏"}
                    </Button>
                    <Button variant="glass" onClick={() => { void handleNewSecretaryTopic(); }}>
                      新话题
                    </Button>
                    <button type="button" className="pp-btn-primary"
                      onClick={() => openNewTaskModal(primaryAgent?.id)}>
                      + 转为任务
                    </button>
                  </div>
                </header>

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
                          <span>{(primaryAgent ?? secretaryAgent) ? agentCode((primaryAgent ?? secretaryAgent)!) : "PM"}</span>
                        </span>
                        <h2>
                          {primaryAgent?.isSecretary
                            ? `向 ${secretaryAgent?.name ?? "总控"} 交代任务或提问`
                            : (currentChannel?.title ?? "你好，有什么可以帮你？")}
                        </h2>
                        <p>
                          {primaryAgent?.isSecretary
                            ? "轻量提问直接回复；复杂或跨专业需求会自动立项并安排牵头负责人推进，只在需要你拍板时通知。"
                            : (currentChannel?.description || primaryAgent?.description || "说出你的想法，专家会自动处理并整理交付结果。")}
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
                        const runAgent = (run.agentId ? agentsById.get(run.agentId) : undefined) ?? primaryAgent ?? secretaryAgent;
                        const runMatters = mattersBySourceRun.get(run.id) ?? [];
                        const runDocs = docsBySourceRun.get(run.id) ?? [];
                        const logs = logsByRun[run.id];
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
                                <time className="pp-msg-rel-time">{formatRelativeDay(msg.createdAt)}</time>
                              </article>
                            ))}

                            {(replies.length > 0 || runMatters.length > 0 || runDocs.length > 0 || run.status === "failed" || run.status === "stopped" || run.artifacts.length > 0 || (run.runtimeKind && run.runtimeKind !== "builtin_api")) && (
                              <div className="agent-reply pp-assistant-turn">
                                {replies.map((msg) => (
                                  <article key={msg.id} className="pp-assistant-msg"
                                    aria-label={runAgent?.name ?? "总控"}>
                                    <div className="pp-assistant-header">
                                      <span className="pp-conv-avatar" data-size="xs" data-tone={agentTone(runAgent)} aria-hidden="true">
                                        <span>{runAgent ? agentCode(runAgent) : "PM"}</span>
                                      </span>
                                      <strong className="pp-assistant-name">{runAgent?.name ?? "总控"}</strong>
                                      {run.runtimeKind && run.runtimeKind !== "builtin_api" && (
                                        <span className="pp-assistant-runtime">{run.runtimeKind}</span>
                                      )}
                                    </div>
                                    <div className="pp-assistant-body">
                                      <AgentMarkdown text={msg.text} incomplete={run.status === "running"}
                                        onOpenLink={openExternalLink} />
                                    </div>
                                    <div className="pp-assistant-foot">
                                      <time className="pp-msg-rel-time">{formatRelativeDay(msg.createdAt)}</time>
                                      <div className="pp-assistant-actions">
                                        <button
                                          type="button"
                                          className="pp-msg-action-btn"
                                          title="复制回复"
                                          onClick={() => { void handleCopyMessage(msg.id, msg.text); }}
                                        >
                                          {copiedMsgId === msg.id ? "已复制" : "复制"}
                                        </button>
                                        {msg.text.trim().length > 40 && (
                                          <button
                                            type="button"
                                            className="pp-msg-action-btn"
                                            title="将此回复保存为右侧计划/文档"
                                            onClick={() => { void handleSaveReplyAsDoc(run.id, msg.text); }}
                                          >
                                            存为侧栏文档
                                          </button>
                                        )}
                                      </div>
                                    </div>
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
                                          <span>{owner ? agentCode(owner) : "PM"}</span>
                                        </span>
                                        <div className="pp-inline-matter-copy">
                                          <span className="pp-row-title">{matter.task.title}</span>
                                          <span className="pp-row-sub">
                                            牵头负责人：{owner?.name ?? "总控"}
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

              <AgentComposer
                composer={composerRef}
                draft={activeDraft}
                onDraftChange={updateDraft}
                label="消息"
                placeholder={primaryAgent?.isSecretary
                  ? `向 ${secretaryAgent?.name ?? "总控"} 交代任务、讨论方案，或拖入文件 / 粘贴图片…`
                  : `向 ${primaryAgent?.name ?? "专家"} 下达指令，或拖入文件 / 粘贴图片…`}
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

      {/* Matter Create Modal */}
      {modal === "task" && (
        <Modal open className="agent-form-modal"
          title="交代新事项"
          description="直接立项为 1 个顶层事项，可留空牵头人由总秘书自动匹配最合适的专家推进。"
          onCancel={() => setModal(null)}
          actions={(
            <>
              <Button variant="text" onClick={() => setModal(null)}>取消</Button>
              <Button variant="filled" className="agent-modal-primary"
                disabled={!taskTitle.trim() || !taskText.trim()}
                onClick={() => { void submitTaskForm(); }}>
                立项推进
              </Button>
            </>
          )}>
          <form className="agent-modal-form" onSubmit={(e) => { void submitTaskForm(e); }}>
            <div className="agent-modal-field">
              <label htmlFor="task-title">事项标题</label>
              <TextField id="task-title" required autoFocus value={taskTitle} placeholder="例如：梳理竞品对比并产出 PPT 大纲"
                onChange={(e) => setTaskTitle(e.target.value)} />
            </div>
            <div className="agent-modal-grid">
              <div className="agent-modal-field">
                <label htmlFor="task-assignee">牵头负责人（可选）</label>
                <CapsuleSelect id="task-assignee" className="agent-modal-select" variant="compact"
                  selectedLabel={selectedTaskAssignee ? `${selectedTaskAssignee.name} (@${selectedTaskAssignee.slug})` : "由总秘书自动指派"}
                  value={taskAssigneeId}
                  onChange={(e) => setTaskAssigneeId(e.target.value)}>
                  <option value="">由总秘书自动指派</option>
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
