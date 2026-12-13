import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type FormEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  Button, CapsuleSelect, ConfirmModal, Modal, Switch, TextField, Tooltip,
} from "../../packages/ui/index.js";
import type {
  ActivityFeedItem, AgentProfile, ApprovalRequest, Artifact, AutomationToolGateMode,
  BackgroundTask, BrowserWorkspaceSnapshot, Channel, ExecutionSafetyMode, ExtensionHandoff, FolderWatcher, GitHubWatcher, GitHubWatchEventType, GitHubWatchReplyMode, InboxItem,
  MailboxMessage, MatterDisposition, MatterDocument, MatterInstructionDeliveryMode, MatterSummary, MatterWaitingMeta, MatterXray, Organization, PlatformEndpoint,
  QuickAction, QuickActionRunMode, Run, RuntimePreset, RuntimeProviderRecord, Snapshot, TaskProject, TaskProjectInput, TaskSchedule, TaskScheduleCadence,
  ToolRegistryRecord, VibeMicroToolDraft, WorkspaceFileEntry, WorkspaceFileSearchResult,
} from "../../packages/agent/protocol.ts";
import type { ConnectorPlatform, ExternalChannelLink, PartnerConnectorRecord } from "../../packages/agent/connectors/types.ts";
import dingtalkLogoUrl from "./assets/connectors/dingtalk.png";
import feishuLogoUrl from "./assets/connectors/feishu.svg";
import githubLogoUrl from "./assets/connectors/github.svg";
import redditLogoUrl from "./assets/connectors/reddit.svg";
import wechatLogoUrl from "./assets/connectors/wechat.svg";
import wecomLogoUrl from "./assets/connectors/wecom.svg";
import {
  formatExternalChannelBadge,
  resolveExternalMessageDisplay,
  type ExternalOriginScopeKind,
} from "../shared/external-message-origin";
import {
  computeStartsAtFromDraft,
  defaultScheduleDraftTiming,
  formatLocalDateInput,
  formatNextRunLabel,
  SCHEDULE_CADENCE_LABELS,
  scheduleToDraftTiming,
  WEEKDAY_LABELS,
  type ScheduleDraftTiming,
} from "../shared/schedule-helpers";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import { extractMentionTokens, matchAgentMentionQuery, resolveMentionToken } from "../../packages/agent/agent-mention.ts";
import {
  BUILTIN_SLASH_COMMANDS,
  applyPlaybookVariables,
  composeComposerPrompt,
  extractPlaybookVariables,
  parseLeadingSlashInput,
  type ComposerDocumentItem,
  type ComposerSkillItem,
  type ComposerSlashCommand,
} from "../../packages/agent/composer-commands.ts";
import { formatRunElapsedDuration } from "../../packages/agent/execution-trace.ts";
import { isActiveMatterPhase } from "../shared/matter-thread-order";
import {
  computeProjectNavActivityMap,
  computeTasksNavBadgeSummary,
  formatProjectNavStatusSummary,
  partitionMyTurnMatters,
  resolveMatterDisposition,
  type TasksWorkbenchView,
} from "../shared/matter-disposition";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import { emptyAgentDraft, type AgentDraft, type AgentDraftAttachment } from "./agent-draft";
import { AgentArtifactCard, AgentArtifactPreview, ToolImagePreview, type AgentArtifactFile } from "./AgentArtifactPreview";
import type { ToolImageTarget } from "./agent-image";
import { UserMessageAttachments, stripLegacyAttachmentDisplayText } from "./UserMessageAttachments";
import { AgentComposer, MAX_ATTACHMENT_BYTES, type DraftUpdate } from "./AgentComposer";
import { AgentLoading } from "./AgentLoading";
import { AgentMarkdown } from "./AgentMarkdown";
import { AgentRunError } from "./AgentRunError";
import { KeylineMarkdownWorkspaceProvider } from "./AgentSnippetCard";
import { agentInternalLink } from "./agent-links";
import { resolveAgentRef } from "./agent-snippets";
import {
  MATTER_PHASE_META, SettingsView, TasksView,
  type CliLogEntry, type SettingsPageId,
} from "./PaperclipViews";
import { PartnerSettingsView, type PartnerSavePayload } from "./PartnerSettingsView";
import { MatterXrayView } from "./MatterXrayView";
import { compilePartnerAppearance, derivePartnerCompanionScene } from "./mofli-partner";
import { PartnerAvatar } from "./PartnerAvatar";
import { UserMessageText } from "./UserMessageText";
import { applyAgentOrder } from "./partner-reorder";
import { usePartnerListDragReorder } from "./usePartnerListDragReorder";
import { useTaskProjectDrag } from "./useTaskProjectDrag";
import { isSameTaskProject, normalizeTaskProjectId } from "./task-project-move-model";
import { QuickCreatePartnerModal } from "./QuickCreatePartnerModal";
import { ComposerApprovalDock } from "./ComposerApprovalDock";
import { ExecutionSafetyModePicker } from "./ExecutionSafetyModePicker";
import {
  countPendingChatApprovalsByChannel,
  selectChannelPendingApprovals,
  type ApprovalResolveExtra,
} from "../shared/approval-presentation";
import {
  StreamCard,
  StreamCardBody,
  StreamCardHeader,
  StreamCardPill,
} from "../shared/StreamCard";
import { isExecutionSafetyMode } from "../shared/execution-safety-modes";
import type { PartnerArchitectDraft } from "../../packages/agent/partner-architect.ts";
import { CommandPaletteModal } from "./CommandPaletteModal";
import { QuickStartGuideCard, QuickStartGuideModal } from "./QuickStartGuideCard";
import {
  computeQuickStartProgress,
  loadQuickStartState,
  markQuickStartStepDone,
  reopenQuickStartGuide,
  saveQuickStartState,
  type GuideModalTab,
  type QuickStartGuideState,
  type QuickStartStepId,
} from "../shared/quick-start-guide";
import { openPinnedToolWindow } from "../shared/tool-launcher";
import { MicroToolRunnerModal } from "./MicroToolModals";
import {
  PlaybookEditorModal,
  PlaybookRunParamsModal,
  type PlaybookInitialDraft,
} from "./PlaybookModal";
import { ChatConversationStage } from "./CompanionStageTransition";
import { runtimeInstallManager } from "../settings/runtime-install-manager";
import { RuntimeBackgroundUpdateCard, RuntimeInstallModal } from "../settings/RuntimeInstallModal";
import {
  formatRelativeDay, InlineDocAttachmentCard, InlinePlanSidebarButton,
} from "./DocumentSidebar";
import {
  ConversationSidebar,
  ConversationSidebarDrawer,
  ConversationSidebarToggle,
  type ConversationSidebarExtension,
} from "./ConversationSidebar";
import { useConversationFilesExtension, type SharedArtifactItem } from "./ConversationFilesExtension";
import { useConversationBrowserExtension } from "./ConversationBrowserExtension";
import { useConversationToolsExtension } from "./ConversationToolsExtension";
import { resolveToolInternalLinkDestination } from "./conversation-tool-routing";
import { usePartnerTasksExtension } from "./PartnerTasksExtension";
import { usePartnerMemoryExtension } from "./PartnerMemoryExtension";
import { resolveBrowserTabConversationTarget } from "../shared/browser-library";
import { WaitMatterModal } from "./WaitMatterModal";
import { ToolsWorkspaceView, type ToolsWorkspaceLaunchRequest } from "./ToolsWorkspaceView";
import type { ProjectToolsLaunchRequest } from "./ProjectToolsView";
import { DeskHeader, DeskHeaderProvider } from "./DeskHeader";
import { DeskListSidebar, DeskListSidebarToggle, useDeskListSidebar } from "./DeskListSidebar";
import { useConversationStreamScroll } from "./conversation-stream-scroll";
import { ScrollToBottomButton } from "./ScrollToBottomButton";
import { solveSplitPaneWidths, useContainerWidth } from "./pane-layout";
import {
  FirstAgentOnboardingStage,
  OrgEditModal,
  OrgOnboardingStage,
  OrgSwitcher,
  type FirstAgentPayload,
} from "./OnboardingFlow";
import { ProjectEditorModal } from "./ProjectEditorModal";
import {
  WATCHER_EXTENSION_PRESETS,
  countScheduleAdvancedOptions,
  countWatcherAdvancedOptions,
  deriveScheduleTitle,
  deriveWatcherTitle,
  isPresetWatcherExtensions,
  normalizeExtensionListKey,
} from "./automation-view-model";
import type { ProjectWikiRevealRequest } from "./ProjectWikiView";
import { CopyActionIcon, RunExecutionTrace } from "./RunExecutionTrace";
import {
  findCanonicalDirectChannel,
  isExpertDirectSelected,
  isExternalChannel,
  isExternalChannelSelected,
  isPartnerExternalListExpanded,
  isTopicChannel,
  isTopicSelected,
  resolveActiveDirectChannel,
  selectExternalChannels,
  selectTopicChannels,
} from "./chat-channel-model";
import "./agent-workspace.css";
import "./paperclip-desk.css";

export type DeskSection = "chat" | "tasks" | "tools" | "settings";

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
  approvals: ApprovalRequest[];
  mailbox: MailboxMessage[];
  matters?: MatterSummary[];
  projects?: TaskProject[];
  allTasks?: BackgroundTask[];
  schedules?: TaskSchedule[];
  watchers?: FolderWatcher[];
  githubWatchers?: GitHubWatcher[];
  connectors?: PartnerConnectorRecord[];
  endpoints?: PlatformEndpoint[];
  externalChannelLinks?: ExternalChannelLink[];
  tools?: ToolRegistryRecord[];
  activity?: ActivityFeedItem[];
  documents?: MatterDocument[];
  quickActions?: QuickAction[];
  inbox?: InboxItem[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  snapshot: Snapshot;
}

interface WorkspaceOpenTarget {
  section?: DeskSection | "inbox" | "browser" | "team" | "dashboard" | "capabilities";
  settingsPage?: SettingsPageId;
  openRuntimeInstallModal?: boolean;
  channelId?: string;
  agentId?: string;
  taskId?: string;
  toolId?: string;
  browserTabId?: string;
  draftText?: string;
  sendImmediately?: boolean;
  attachments?: { id: string; name: string; type?: string; contextId?: string; base64?: string }[];
}

const DEFAULT_CHANNEL = "channel:general";
const DEFAULT_SECRETARY_CHANNEL_ID = DEFAULT_CHANNEL;
const LAST_CHANNEL_KEY = "keyline.agent.v2.lastTopicId";
const LAST_SECTION_KEY = "keyline.paperclip.section";
const clockFormatter = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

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

function deriveTaskTitleFromText(raw: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^([#>*\-+]+|\d+[.)、])\s*/, "").trim())
    .find(Boolean);
  if (!firstLine) return "新任务";
  const normalized = firstLine.replace(/\s+/g, " ").trim();
  const sentence = normalized.split(/[。！？!?；;]/)[0]?.trim() ?? "";
  const candidate = sentence.length >= 4 && sentence.length <= 36 ? sentence : normalized;
  if (candidate.length <= 38) return candidate;
  return `${candidate.slice(0, 37).trimEnd()}…`;
}

function normalizeSection(raw?: string | null): DeskSection {
  if (raw === "inbox" || raw === "tasks") return "tasks";
  if (raw === "chat" || raw === "tools" || raw === "settings") {
    return raw;
  }
  if (raw === "team" || raw === "browser") return "chat";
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

const WEBHOOK_LOGO_DATA_URL = `data:image/svg+xml;utf8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><rect width="24" height="24" rx="6" fill="#4F46E5"/><path d="M12 6a2.3 2.3 0 1 0 0 4.6A2.3 2.3 0 0 0 12 6Zm0 4.6v2.1m0 0-3.4 3.6m3.4-3.6 3.4 3.6M7.2 15.8a1.9 1.9 0 1 0 2.6.6m7-0.6a1.9 1.9 0 1 1-2.6.6" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
)}`;

const CONNECTOR_PLATFORM_LOGO_URLS: Record<ConnectorPlatform, string> = {
  feishu: feishuLogoUrl,
  dingtalk: dingtalkLogoUrl,
  wechat: wechatLogoUrl,
  wecom: wecomLogoUrl,
  github: githubLogoUrl,
  reddit: redditLogoUrl,
  webhook: WEBHOOK_LOGO_DATA_URL,
};

function ExternalPlatformIcon({
  platformKey,
  scopeKind,
  size = 14,
}: {
  platformKey: ConnectorPlatform | "external";
  scopeKind: ExternalOriginScopeKind;
  size?: number;
}) {
  if (platformKey !== "external") {
    return (
      <img
        src={CONNECTOR_PLATFORM_LOGO_URLS[platformKey]}
        alt=""
        width={size}
        height={size}
        className="pp-partner-ext-logo"
        draggable={false}
        aria-hidden="true"
      />
    );
  }
  return <ExternalOriginGlyph scopeKind={scopeKind} />;
}

function ExternalOriginGlyph({ scopeKind }: { scopeKind: ExternalOriginScopeKind }) {
  if (scopeKind === "group") {
    return (
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="6" cy="5.5" r="2.2" />
        <path d="M2.2 13c.4-2.1 1.9-3.3 3.8-3.3s3.4 1.2 3.8 3.3" />
        <circle cx="11.2" cy="6.2" r="1.7" />
        <path d="M10.8 10c1.4.2 2.5 1.1 2.9 2.7" />
      </svg>
    );
  }
  if (scopeKind === "relay") {
    return (
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2.5 8h9.5M8.8 4.8 12 8l-3.2 3.2" />
      </svg>
    );
  }
  if (scopeKind === "forum") {
    return (
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M6.2 2.8 4.8 13.2M11.2 2.8 9.8 13.2M3 6.2h10.2M2.4 10h10.2" />
      </svg>
    );
  }
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 4.2a1.7 1.7 0 0 1 1.7-1.7h6.6A1.7 1.7 0 0 1 13 4.2v4.9a1.7 1.7 0 0 1-1.7 1.7H7.2L4.2 13.3v-2.5H4.7A1.7 1.7 0 0 1 3 9.1V4.2Z" />
    </svg>
  );
}

function NavIcon({ kind }: { kind: Exclude<DeskSection, "settings"> }) {
  switch (kind) {
    case "chat":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="10" cy="5.2" r="2.3" />
          <circle cx="4.8" cy="14.2" r="2" />
          <circle cx="15.2" cy="14.2" r="2" />
          <path d="M10 7.5v2.6m0 0H4.8v2.1m5.2-2.1h5.2v2.1" />
        </svg>
      );
    case "tasks":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3.2" y="3.2" width="13.6" height="13.6" rx="3" />
          <path d="M6.8 10.1 9 12.3l4.4-4.6" />
        </svg>
      );
    case "tools":
      return (
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="3" width="5.8" height="5.8" rx="1.4" />
          <rect x="11.2" y="3" width="5.8" height="5.8" rx="1.4" />
          <rect x="3" y="11.2" width="5.8" height="5.8" rx="1.4" />
          <path d="M14.1 11.4v5.2M11.5 14h5.2" />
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
  const [toolsLaunchRequest, setToolsLaunchRequest] = useState<ToolsWorkspaceLaunchRequest | null>(null);
  const [pendingToolsShortcuts, setPendingToolsShortcuts] = useState(false);
  const [headerSlotEl, setHeaderSlotEl] = useState<HTMLDivElement | null>(null);
  const [settingsPage, setSettingsPage] = useState<SettingsPageId>("runtimes");
  const [pendingRuntimeLoginRequest, setPendingRuntimeLoginRequest] = useState<{ preset: RuntimePreset; nonce: number } | null>(null);
  const runtimeInstallState = useSyncExternalStore(
    runtimeInstallManager.subscribe,
    runtimeInstallManager.getSnapshot,
    runtimeInstallManager.getSnapshot,
  );
  const runtimeInstallModalOpen = Boolean(
    runtimeInstallState.modalOpen && runtimeInstallState.activeJob && runtimeInstallState.activeEntry,
  );
  const runtimeInstallCompletionSeqRef = useRef(runtimeInstallState.completionSeq);
  const convSearchRef = useRef<HTMLInputElement | null>(null);
  const [convQuery, setConvQuery] = useState("");
  const [bundle, setBundle] = useState<WorkspaceBundle | null>(null);
  const [channelId, setChannelIdState] = useState<string>(() => initialChannelId || readStoredChannel());
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [taskAgentFilter, setTaskAgentFilter] = useState<string>("all");
  const [taskProjectFilter, setTaskProjectFilter] = useState<string>("all");
  const [taskWorkbenchView, setTaskWorkbenchView] = useState<TasksWorkbenchView>("my_turn");
  const [projectWikiActive, setProjectWikiActive] = useState(false);
  const [projectToolsActive, setProjectToolsActive] = useState(false);
  const [projectToolsLaunchRequest, setProjectToolsLaunchRequest] = useState<ProjectToolsLaunchRequest | null>(null);
  const [companionToolRequest, setCompanionToolRequest] = useState<{
    toolId: string;
    projectId?: string;
    toggle?: boolean;
    nonce: number;
  } | null>(null);
  const [activeCompanionToolId, setActiveCompanionToolId] = useState<string | null>(null);
  const mountedMatterIdRef = useRef<string | null>(null);
  const sectionRef = useRef<DeskSection>(section);
  sectionRef.current = section;
  const [wikiRevealRequest, setWikiRevealRequest] = useState<ProjectWikiRevealRequest | null>(null);
  const [archivedProjectsOpen, setArchivedProjectsOpen] = useState(false);
  const [tasksRailRevealSeq, setTasksRailRevealSeq] = useState(0);
  const projectReorderSeqRef = useRef(0);
  const [waitModalMatter, setWaitModalMatter] = useState<MatterSummary | null>(null);
  const [waitModalBusy, setWaitModalBusy] = useState(false);
  const openTasksNavRef = useRef<() => void>(() => {});
  const [projectModal, setProjectModal] = useState<{ mode: "create"; assignMatterId?: string } | { mode: "edit"; project: TaskProject } | null>(null);
  const [xrayMatterId, setXrayMatterId] = useState<string | null>(null);
  const [localDraft, setLocalDraft] = useState<AgentDraft>(emptyAgentDraft);
  const activeDraft = controlledDraft ?? localDraft;
  const updateDraft: DraftUpdate = useCallback((next) => {
    if (onDraftChange) onDraftChange(next);
    else setLocalDraft(next);
  }, [onDraftChange]);

  const setSection = useCallback((next: DeskSection) => {
    setSectionState(next);
    if (next !== "chat") setPartnerConfigMode(null);
    try { localStorage.setItem(LAST_SECTION_KEY, next); } catch { /* ignore */ }
  }, []);

  const setChannelId = useCallback((id: string) => {
    setChannelIdState(id);
    try { localStorage.setItem(LAST_CHANNEL_KEY, id); } catch { /* ignore */ }
  }, []);

  const composerRef = useRef<HTMLTextAreaElement>(null);
  const taskComposerRef = useRef<HTMLTextAreaElement>(null);
  const taskModalBackdropDownRef = useRef(false);
  const taskModalCloseTimerRef = useRef<number | null>(null);
  const chatMenuRef = useRef<HTMLDivElement>(null);
  const [chatMenuOpen, setChatMenuOpen] = useState(false);

  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState("");
  const [probing, setProbing] = useState(false);
  const autoDiscoveredRef = useRef(false);
  const discoveringRef = useRef(false);
  const lastOnboardingDiscoverKeyRef = useRef("");
  const [logsByRun, setLogsByRun] = useState<Record<string, CliLogEntry[]>>({});
  const [xrayByMatter, setXrayByMatter] = useState<Record<string, MatterXray>>({});
  const [chatPreviewArtifact, setChatPreviewArtifact] = useState<AgentArtifactFile | null>(null);
  const [chatPreviewToolImage, setChatPreviewToolImage] = useState<ToolImageTarget | null>(null);
  const [modal, setModal] = useState<"task" | "schedule" | "watcher" | "github_watcher" | "create-partner" | null>(null);
  // GitHub Repository Watcher modal state
  const [editingGhWatcherId, setEditingGhWatcherId] = useState<string | null>(null);
  const [ghWatchTitle, setGhWatchTitle] = useState("");
  const [ghWatchEndpointId, setGhWatchEndpointId] = useState("");
  const [ghWatchRepo, setGhWatchRepo] = useState("");
  const [ghWatchEvents, setGhWatchEvents] = useState<GitHubWatchEventType[]>(["issues_opened", "issue_comments"]);
  const [ghWatchLabels, setGhWatchLabels] = useState("");
  const [ghWatchReplyMode, setGhWatchReplyMode] = useState<GitHubWatchReplyMode>("require_approval");
  const [ghWatchPollSec, setGhWatchPollSec] = useState(120);
  const [ghWatchPrompt, setGhWatchPrompt] = useState("");
  const [ghWatchAgentId, setGhWatchAgentId] = useState("");
  const [ghWatchProjectId, setGhWatchProjectId] = useState("");
  const [ghWatchNotifyRef, setGhWatchNotifyRef] = useState("");
  const [ghWatchIgnoreSelf, setGhWatchIgnoreSelf] = useState(false);
  const [ghWatchAdvancedOpen, setGhWatchAdvancedOpen] = useState(false);
  const [submittingGhWatcher, setSubmittingGhWatcher] = useState(false);
  const [ghReposOptions, setGhReposOptions] = useState<Array<{ fullName: string; private: boolean; description?: string }>>([]);
  const [loadingGhRepos, setLoadingGhRepos] = useState(false);
  const [taskModalIntent, setTaskModalIntent] = useState<"task" | "micro_tool">("task");
  const [taskModalSourceContext, setTaskModalSourceContext] = useState("");
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [guideModalTab, setGuideModalTab] = useState<GuideModalTab | null>(null);
  const [guideInitialStep, setGuideInitialStep] = useState<QuickStartStepId>("flash_launcher");
  const [quickStartState, setQuickStartState] = useState<QuickStartGuideState>(() =>
    loadQuickStartState(typeof window !== "undefined" ? window.localStorage : null),
  );
  const quickStartProgress = useMemo(() => computeQuickStartProgress(quickStartState), [quickStartState]);

  const updateQuickStartState = useCallback((updater: (prev: QuickStartGuideState) => QuickStartGuideState) => {
    setQuickStartState((prev) => {
      const next = updater(prev);
      saveQuickStartState(typeof window !== "undefined" ? window.localStorage : null, next);
      return next;
    });
  }, []);

  useEffect(() => {
    const onNavigateCapability = (event: Event) => {
      const surface = (event as CustomEvent<{ surface?: string }>).detail?.surface;
      if (surface === "shortcut") {
        setXrayMatterId(null);
        setPartnerConfigMode(null);
        setPendingToolsShortcuts(true);
        setSection("tools");
      } else if (surface === "micro_tool") {
        setXrayMatterId(null);
        setPartnerConfigMode(null);
        setPendingToolsShortcuts(false);
        const firstTool = (bundle?.tools ?? []).find((t) => t.enabled);
        if (firstTool) {
          setToolsLaunchRequest({ toolId: firstTool.id, nonce: Date.now() });
        }
        setSection("tools");
      } else if (surface === "automation") {
        setTaskWorkbenchView("automations");
        setTasksRailRevealSeq((n) => n + 1);
        setSection("tasks");
      } else if (surface === "skill") {
        setSettingsPage("skills");
        setSection("settings");
      }
    };
    window.addEventListener("keyline:navigate-capability", onNavigateCapability);
    return () => window.removeEventListener("keyline:navigate-capability", onNavigateCapability);
  }, [bundle?.tools]);

  useEffect(() => {
    let active = true;
    const sub = listen<string>("quickstart-signal", ({ payload }) => {
      if (!active) return;
      if (payload === "launcher") {
        updateQuickStartState((prev) => markQuickStartStepDone(prev, "flash_launcher"));
      } else if (payload === "screenshot") {
        updateQuickStartState((prev) => markQuickStartStepDone(prev, "screenshot_ask"));
      } else if (payload === "context") {
        updateQuickStartState((prev) => markQuickStartStepDone(prev, "context_menu"));
      }
    });
    return () => {
      active = false;
      void sub.then((fn) => fn()).catch(() => {});
    };
  }, [updateQuickStartState]);
  const [playbookEditorDraft, setPlaybookEditorDraft] = useState<PlaybookInitialDraft | null>(null);
  const [pendingPlaybookRun, setPendingPlaybookRun] = useState<{ playbook: QuickAction; trailingBody: string } | null>(null);
  const [activeMicroToolId, setActiveMicroToolId] = useState<string | null>(null);
  const [focusedApprovalId, setFocusedApprovalId] = useState<string | null>(null);
  const [focusedMatterDocId, setFocusedMatterDocId] = useState<string | null>(null);
  const [savingPartnerSafetyMode, setSavingPartnerSafetyMode] = useState(false);
  const [newTaskSafetyOverride, setNewTaskSafetyOverride] = useState<ExecutionSafetyMode | null>(null);
  const [channelSafetyOverrides, setChannelSafetyOverrides] = useState<Record<string, ExecutionSafetyMode>>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem("keyline.agent.channelSafetyOverrides") || "{}") as Record<string, unknown>;
      const valid: Record<string, ExecutionSafetyMode> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (isExecutionSafetyMode(v)) valid[k] = v;
      }
      return valid;
    } catch {
      return {};
    }
  });
  const [optimisticTaskSafetyOverrides, setOptimisticTaskSafetyOverrides] = useState<
    Record<string, ExecutionSafetyMode | null>
  >({});

  const setChannelSafetyOverride = useCallback((targetChannelId: string, mode: ExecutionSafetyMode | null) => {
    setChannelSafetyOverrides((prev) => {
      const next = { ...prev };
      if (mode) next[targetChannelId] = mode;
      else delete next[targetChannelId];
      try { localStorage.setItem("keyline.agent.channelSafetyOverrides", JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  const resolveTaskSafetyOverride = useCallback((
    targetTaskId: string,
    matter?: MatterSummary,
  ): ExecutionSafetyMode | null => {
    if (Object.prototype.hasOwnProperty.call(optimisticTaskSafetyOverrides, targetTaskId)) {
      return optimisticTaskSafetyOverrides[targetTaskId] ?? null;
    }
    return matter?.task.executionSafetyMode ?? null;
  }, [optimisticTaskSafetyOverrides]);

  // Partner configuration panel inside unified Chat view (edit active partner or create new partner)
  const [partnerConfigMode, setPartnerConfigMode] = useState<
    | null
    | { mode: "edit"; agentId: string }
    | { mode: "create"; initialDraft?: PartnerArchitectDraft; initialProviderId?: string }
  >(null);
  const partnerConfigOpenRef = useRef(false);
  partnerConfigOpenRef.current = Boolean(partnerConfigMode);

  const snapshotRuns = bundle?.snapshot.runs;
  const snapshotMessages = bundle?.snapshot.messages;
  const lastSnapshotRun = snapshotRuns && snapshotRuns.length > 0 ? snapshotRuns[snapshotRuns.length - 1] : undefined;
  const lastSnapshotMsg = snapshotMessages && snapshotMessages.length > 0 ? snapshotMessages[snapshotMessages.length - 1] : undefined;
  const chatContentVersion = [
    bundle?.snapshot.channelId ?? "",
    snapshotRuns?.length ?? 0,
    snapshotMessages?.length ?? 0,
    lastSnapshotRun?.id ?? "",
    lastSnapshotRun?.status ?? "",
    lastSnapshotRun?.updatedAt ?? 0,
    lastSnapshotRun?.tools.length ?? 0,
    lastSnapshotRun?.thinking?.length ?? 0,
    lastSnapshotMsg?.id ?? "",
    lastSnapshotMsg?.text.length ?? 0,
  ].join(":");
  const chatScroll = useConversationStreamScroll({
    resetKey: `${section}:${channelId}:${bundle?.snapshot.channelId ?? ""}:${Boolean(partnerConfigMode)}`,
    contentVersion: chatContentVersion,
  });

  // Task form state (uses unified AgentDraft so task modal shares the exact same composer experience)
  const [taskDraft, setTaskDraft] = useState<AgentDraft>(() => emptyAgentDraft());
  const [taskAssigneeId, setTaskAssigneeId] = useState("");
  const [taskProjectId, setTaskProjectId] = useState("");
  const [schedProjectId, setSchedProjectId] = useState("");
  const [watchProjectId, setWatchProjectId] = useState("");
  const [submittingTask, setSubmittingTask] = useState(false);
  const [taskModalClosing, setTaskModalClosing] = useState(false);

  // Schedule form state (supports both create & edit with exact time/weekday/cadence + playbook + connector push)
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
  const [schedTitle, setSchedTitle] = useState("");
  const [schedText, setSchedText] = useState("");
  const [schedTiming, setSchedTiming] = useState<ScheduleDraftTiming>(() => defaultScheduleDraftTiming());
  const [schedAgentId, setSchedAgentId] = useState("");
  const [schedPlaybookId, setSchedPlaybookId] = useState("");
  const [schedToolId, setSchedToolId] = useState("");
  const [schedToolInputJson, setSchedToolInputJson] = useState("");
  const [schedToolGateMode, setSchedToolGateMode] = useState<AutomationToolGateMode>("always");
  const [schedNotifyBindingId, setSchedNotifyBindingId] = useState("");
  const [schedNotifyChatId, setSchedNotifyChatId] = useState("");
  const [schedOnlyOnChange, setSchedOnlyOnChange] = useState(false);
  const [schedShowMore, setSchedShowMore] = useState(false);
  const [submittingSchedule, setSubmittingSchedule] = useState(false);

  // Folder watcher form state
  const [editingWatcherId, setEditingWatcherId] = useState<string | null>(null);
  const [watchTitle, setWatchTitle] = useState("");
  const [watchFolderPath, setWatchFolderPath] = useState("");
  const [watchExtensionsText, setWatchExtensionsText] = useState("");
  const [watchRecursive, setWatchRecursive] = useState(false);
  const [watchGlobPattern, setWatchGlobPattern] = useState("");
  const [watchPrompt, setWatchPrompt] = useState("");
  const [watchPlaybookId, setWatchPlaybookId] = useState("");
  const [watchToolId, setWatchToolId] = useState("");
  const [watchToolGateMode, setWatchToolGateMode] = useState<AutomationToolGateMode>("always");
  const [watchAgentId, setWatchAgentId] = useState("");
  const [watchNotifyBindingId, setWatchNotifyBindingId] = useState("");
  const [watchNotifyChatId, setWatchNotifyChatId] = useState("");
  const [watchShowMore, setWatchShowMore] = useState(false);
  const [submittingWatcher, setSubmittingWatcher] = useState(false);
  const [pickingWatchDir, setPickingWatchDir] = useState(false);

  const [pendingTarget, setPendingTarget] = useState<WorkspaceOpenTarget | null>(null);
  const [pendingDeleteMatter, setPendingDeleteMatter] = useState<MatterSummary | null>(null);
  const [deletingMatter, setDeletingMatter] = useState(false);
  const partnerListRail = useDeskListSidebar({
    openStorageKey: "keyline.paperclip.partnerRailOpen",
  });
  const [docSidebarOpen, setDocSidebarOpen] = useState<boolean>(false);
  const [workspaceSidebarWidth, setWorkspaceSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("keyline.paperclip.wsSidebarWidth"));
      if (Number.isFinite(saved) && saved >= 280 && saved <= 960) return Math.round(saved);
    } catch { /* ignore */ }
    return 360;
  });
  const [workspaceSidebarFullscreen, setWorkspaceSidebarFullscreen] = useState(false);
  const [workspaceSidebarResizing, setWorkspaceSidebarResizing] = useState(false);
  const [wsHeaderSlotEl, setWsHeaderSlotEl] = useState<HTMLDivElement | null>(null);
  const [workspaceSidebarTab, setWorkspaceSidebarTab] = useState<string>("files");
  const [sidebarTaskId, setSidebarTaskId] = useState<string | null>(null);
  const [sidebarTaskOpenSeq, setSidebarTaskOpenSeq] = useState(0);
  const [partnerSidebarToolId, setPartnerSidebarToolId] = useState<string | null>(null);
  const [partnerSidebarToolReloadSeq, setPartnerSidebarToolReloadSeq] = useState(0);
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [sidebarDocOpenSeq, setSidebarDocOpenSeq] = useState(0);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [sentExternalMsgIds, setSentExternalMsgIds] = useState<Record<string, boolean>>({});
  const [pendingExternalSend, setPendingExternalSend] = useState<{
    messageId: string;
    channelId: string;
    platformLabel: string;
    chatTitle: string;
    botLabel: string;
    text: string;
  } | null>(null);
  const [sendingExternalMessage, setSendingExternalMessage] = useState(false);
  const [externalSendError, setExternalSendError] = useState("");
  const [creatingOrg, setCreatingOrg] = useState(false);
  const [orgSwitcherOpen, setOrgSwitcherOpen] = useState(false);
  const [editingOrg, setEditingOrg] = useState<Organization | null>(null);
  const [expandedExtPartners, setExpandedExtPartners] = useState<Record<string, boolean>>({});
  const [extSwitcherOpen, setExtSwitcherOpen] = useState(false);
  const extSwitcherRef = useRef<HTMLDivElement>(null);
  const [chatLayoutRef, chatLayoutWidth] = useContainerWidth<HTMLDivElement>();
  const [onboardingBusy, setOnboardingBusy] = useState(false);
  const [onboardingError, setOnboardingError] = useState("");
  const [onboardingDiscovering, setOnboardingDiscovering] = useState(false);
  const platformCaps = usePlatformCapabilities();

  const chatPaneLayout = useMemo(
    () => solveSplitPaneWidths({
      containerWidth: chatLayoutWidth,
      centerMin: 360,
      left: {
        open: partnerListRail.open && !partnerConfigMode && !workspaceSidebarFullscreen,
        desired: partnerListRail.width,
        min: 200,
        max: 420,
      },
      right: {
        open: docSidebarOpen && !partnerConfigMode && !workspaceSidebarFullscreen,
        desired: workspaceSidebarWidth,
        min: 280,
        max: 960,
      },
    }),
    [
      chatLayoutWidth,
      partnerListRail.open,
      partnerListRail.width,
      docSidebarOpen,
      workspaceSidebarWidth,
      partnerConfigMode,
      workspaceSidebarFullscreen,
    ],
  );

  const updateWorkspaceSidebarWidth = useCallback((nextWidth: number) => {
    const clamped = Math.round(Math.max(280, Math.min(chatPaneLayout.maxRight, nextWidth)));
    setWorkspaceSidebarWidth(clamped);
    try { localStorage.setItem("keyline.paperclip.wsSidebarWidth", String(clamped)); } catch { /* ignore */ }
  }, [chatPaneLayout.maxRight]);

  const {
    open: partnerRailOpen,
    setOpen: setPartnerRailOpen,
    width: partnerRailWidth,
    setWidth: setPartnerRailWidth,
    setResizing: setPartnerRailResizing,
  } = partnerListRail;

  const setDocSidebarVisible = useCallback((open: boolean) => {
    if (open && !chatPaneLayout.canFitBoth && partnerRailOpen) {
      setPartnerRailOpen(false);
    }
    setDocSidebarOpen(open);
    if (!open) setWorkspaceSidebarFullscreen(false);
  }, [chatPaneLayout.canFitBoth, partnerRailOpen, setPartnerRailOpen]);

  const openPartnerListRail = useCallback(() => {
    if (!chatPaneLayout.canFitBoth && docSidebarOpen) {
      setDocSidebarOpen(false);
      setWorkspaceSidebarFullscreen(false);
    }
    setPartnerRailOpen(true);
  }, [chatPaneLayout.canFitBoth, docSidebarOpen, setPartnerRailOpen]);

  const togglePartnerListRail = useCallback(() => {
    if (partnerRailOpen) {
      setPartnerRailOpen(false);
    } else {
      openPartnerListRail();
    }
  }, [openPartnerListRail, partnerRailOpen, setPartnerRailOpen]);

  const handlePartnerRailResizingChange = useCallback((resizing: boolean) => {
    if (resizing && docSidebarOpen && chatPaneLayout.rightWidth < workspaceSidebarWidth) {
      setWorkspaceSidebarWidth(chatPaneLayout.rightWidth);
      try { localStorage.setItem("keyline.paperclip.wsSidebarWidth", String(chatPaneLayout.rightWidth)); } catch { /* ignore */ }
    }
    setPartnerRailResizing(resizing);
  }, [docSidebarOpen, chatPaneLayout.rightWidth, workspaceSidebarWidth, setPartnerRailResizing]);

  const handleWorkspaceSidebarResizingChange = useCallback((resizing: boolean) => {
    if (resizing && partnerRailOpen && chatPaneLayout.leftWidth < partnerRailWidth) {
      setPartnerRailWidth(chatPaneLayout.leftWidth);
    }
    setWorkspaceSidebarResizing(resizing);
  }, [partnerRailOpen, partnerRailWidth, setPartnerRailWidth, chatPaneLayout.leftWidth]);

  useEffect(() => {
    if (
      section === "chat"
      && !partnerConfigMode
      && !workspaceSidebarFullscreen
      && chatLayoutWidth > 0
      && !chatPaneLayout.canFitBoth
      && partnerListRail.open
      && docSidebarOpen
    ) {
      setDocSidebarOpen(false);
    }
  }, [
    section,
    partnerConfigMode,
    workspaceSidebarFullscreen,
    chatLayoutWidth,
    chatPaneLayout.canFitBoth,
    partnerListRail.open,
    docSidebarOpen,
  ]);

  useEffect(() => {
    if (section !== "chat" || partnerConfigMode) {
      setWorkspaceSidebarFullscreen(false);
    }
    if (section !== "chat") {
      setDocSidebarOpen(false);
      setSidebarDocOpenSeq(0);
    }
  }, [section, partnerConfigMode]);

  const openDocumentInSidebar = useCallback((doc: MatterDocument) => {
    setActiveDocId(doc.id);
    setWorkspaceSidebarTab("files");
    setSidebarDocOpenSeq((n) => n + 1);
    setDocSidebarVisible(true);
  }, [setDocSidebarVisible]);

  const bundleSyncEpochRef = useRef(0);
  const partnerReorderSeqRef = useRef(0);

  const loadBundle = useCallback(async (targetChannel?: string, targetOrgId?: string) => {
    const cid = targetChannel ?? channelId;
    const epoch = ++bundleSyncEpochRef.current;
    try {
      const next = await workspaceRpc<WorkspaceBundle>("channel_workspace_bundle", {
        channelId: cid,
        ...(targetOrgId ? { orgId: targetOrgId } : {}),
      });
      if (epoch === bundleSyncEpochRef.current) {
        setBundle(next);
        setError("");
      }
      return next;
    } catch (failure) {
      if (epoch === bundleSyncEpochRef.current) {
        setError(errorText(failure));
      }
      return null;
    }
  }, [channelId]);

  // Built-in 0-Token A2UI tools are seeded natively by WorkspaceStore on boot.

  const handleConfirmDeleteMatter = useCallback(async () => {
    if (!pendingDeleteMatter || deletingMatter) return;
    const targetId = pendingDeleteMatter.task.id;
    setDeletingMatter(true);
    try {
      await workspaceRpc("matter_delete", { taskId: targetId });
      setPendingDeleteMatter(null);
      setXrayMatterId((curr) => (curr === targetId ? null : curr));
      setSidebarTaskId((curr) => (curr === targetId ? null : curr));
      setSelectedTaskId((curr) => (curr === targetId ? null : curr));
      setXrayByMatter((prev) => {
        if (!(targetId in prev)) return prev;
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setDeletingMatter(false);
    }
  }, [pendingDeleteMatter, deletingMatter, loadBundle]);

  useEffect(() => {
    void loadBundle(channelId);
  }, [channelId, loadBundle]);

  // Re-attach to any still-running background runtime install/upgrade job in sidecar on startup
  useEffect(() => {
    if (!bundle) return;
    void runtimeInstallManager.hydrateFromBackend();
  }, [bundle]);

  // Keep workspace providers fresh whenever a background runtime install/upgrade finishes
  useEffect(() => {
    if (runtimeInstallState.completionSeq === runtimeInstallCompletionSeqRef.current) return;
    runtimeInstallCompletionSeqRef.current = runtimeInstallState.completionSeq;
    void loadBundle();
  }, [runtimeInstallState.completionSeq, loadBundle]);

  useEffect(() => {
    let mounted = true;
    const receive = (target: WorkspaceOpenTarget | null) => {
      if (!target || !mounted) return;
      setPendingTarget(target);
    };
    void invoke<WorkspaceOpenTarget | null>("agent_workspace_take_target").then(receive).catch(() => {});
    const unlisteners: (() => void)[] = [];
    let eventBundleTimer: number | null = null;
    let lastEventBundleSyncAt = 0;
    const scheduleEventBundleSync = () => {
      const now = Date.now();
      const elapsed = now - lastEventBundleSyncAt;
      if (elapsed >= 320 && eventBundleTimer === null) {
        lastEventBundleSyncAt = now;
        void loadBundle(channelId);
        return;
      }
      if (eventBundleTimer === null) {
        eventBundleTimer = window.setTimeout(() => {
          eventBundleTimer = null;
          if (!mounted) return;
          lastEventBundleSyncAt = Date.now();
          void loadBundle(channelId);
        }, Math.max(120, 320 - elapsed));
      }
    };
    void Promise.all([
      listen<Snapshot>("agent-event", (event) => {
        if (!mounted) return;
        const incoming = event.payload;
        setBundle((current) => {
          if (!current) return current;
          if (incoming.channelId && incoming.channelId !== channelId) return current;
          return { ...current, snapshot: incoming };
        });
        scheduleEventBundleSync();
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
      if (eventBundleTimer !== null) {
        window.clearTimeout(eventBundleTimer);
        eventBundleTimer = null;
      }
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

  // Track transient celebration / terminal reaction right after an active run finishes
  const [celebratingRunId, setCelebratingRunId] = useState<string | null>(null);
  const [recentTerminalRunId, setRecentTerminalRunId] = useState<string | null>(null);
  const trackedRunningIdRef = useRef<string | null>(null);
  const trackedChannelIdRef = useRef<string>(channelId);
  const chatMainRef = useRef<HTMLDivElement>(null);
  const [dotWhisper, setDotWhisper] = useState<string | null>(null);
  const dotWhisperTimerRef = useRef<number | null>(null);
  const dotPokeCountRef = useRef(0);
  const [desktopPetVisible, setDesktopPetVisible] = useState(false);
  const [browserSnapshot, setBrowserSnapshot] = useState<BrowserWorkspaceSnapshot | null>(null);
  const [preferredBrowserTabId, setPreferredBrowserTabId] = useState<string | null>(null);
  const [matterBrowserReveal, setMatterBrowserReveal] = useState<{
    matterId: string;
    tabId?: string;
    nonce: number;
  } | null>(null);

  const openBrowserSettings = useCallback(() => {
    setPartnerConfigMode(null);
    setXrayMatterId(null);
    setSettingsPage("browser");
    setSection("settings");
  }, [setSection]);

  const openEmbeddedBrowserRef = useRef<(opts?: {
    tabId?: string;
    taskId?: string;
    rootTaskId?: string;
    channelId?: string;
    agentId?: string;
  }) => void>(() => {});

  useEffect(() => {
    let mounted = true;
    void invoke<boolean>("desktop_pet_is_visible").then((visible) => {
      if (mounted) setDesktopPetVisible(Boolean(visible));
    }).catch(() => {});
    void workspaceRpc<BrowserWorkspaceSnapshot>("browser_status", {}).then((snap) => {
      if (mounted && snap && "tabs" in snap) setBrowserSnapshot(snap);
    }).catch(() => {});
    let unlisten: (() => void) | undefined;
    let unlistenBrowser: (() => void) | undefined;
    let unlistenReveal: (() => void) | undefined;
    let unlistenShortcut: (() => void) | undefined;
    void listen<{ visible: boolean }>("desktop-pet-state", (event) => {
      if (mounted) setDesktopPetVisible(Boolean(event.payload?.visible));
    }).then((fn) => {
      if (mounted) unlisten = fn;
      else fn();
    }).catch(() => {});
    void listen<BrowserWorkspaceSnapshot>("browser-state", (event) => {
      if (mounted && event.payload && "tabs" in event.payload) {
        setBrowserSnapshot(event.payload);
      }
    }).then((fn) => {
      if (mounted) unlistenBrowser = fn;
      else fn();
    }).catch(() => {});
    void listen<{
      tabId?: string;
      taskId?: string;
      rootTaskId?: string;
      channelId?: string;
      agentId?: string;
    }>("browser-reveal-tab", (event) => {
      if (!mounted) return;
      openEmbeddedBrowserRef.current(event.payload ?? {});
    }).then((fn) => {
      if (mounted) unlistenReveal = fn;
      else fn();
    }).catch(() => {});
    void listen<{ key?: string }>("browser-shortcut", (event) => {
      if (!mounted) return;
      const key = event.payload?.key;
      if (key === "k") {
        setCommandPaletteOpen((open) => !open);
      } else if (key === "1") {
        openTasksNavRef.current();
      } else if (key === "2") {
        setSection("chat");
      } else if (key === "3") {
        setXrayMatterId(null);
        setPartnerConfigMode(null);
        setSection("tools");
      }
    }).then((fn) => {
      if (mounted) unlistenShortcut = fn;
      else fn();
    }).catch(() => {});

    const onCustomOpenBrowser = (event: Event) => {
      const detail = (event as CustomEvent<{
        tabId?: string;
        taskId?: string;
        rootTaskId?: string;
        channelId?: string;
        agentId?: string;
      }>).detail;
      openEmbeddedBrowserRef.current(detail);
    };
    window.addEventListener("keyline:open-browser-tab", onCustomOpenBrowser);

    return () => {
      mounted = false;
      unlisten?.();
      unlistenBrowser?.();
      unlistenReveal?.();
      unlistenShortcut?.();
      window.removeEventListener("keyline:open-browser-tab", onCustomOpenBrowser);
    };
  }, [setSection]);

  useEffect(() => {
    const onWorkspaceRefresh = () => {
      void loadBundle();
    };
    window.addEventListener("keyline:workspace-refresh", onWorkspaceRefresh);
    return () => window.removeEventListener("keyline:workspace-refresh", onWorkspaceRefresh);
  }, [loadBundle]);

  useEffect(() => () => {
    if (dotWhisperTimerRef.current !== null) {
      window.clearTimeout(dotWhisperTimerRef.current);
    }
  }, []);

  const showDotWhisper = useCallback((text: string, durationMs = 2800) => {
    setDotWhisper(text);
    if (dotWhisperTimerRef.current !== null) {
      window.clearTimeout(dotWhisperTimerRef.current);
    }
    dotWhisperTimerRef.current = window.setTimeout(() => {
      setDotWhisper(null);
      dotWhisperTimerRef.current = null;
    }, durationMs);
  }, []);

  const handleToggleDesktopPet = useCallback(async () => {
    try {
      const nextVisible = await invoke<boolean>("desktop_pet_toggle");
      setDesktopPetVisible(Boolean(nextVisible));
    } catch (failure) {
      setError(errorText(failure));
    }
  }, []);

  useEffect(() => {
    if (trackedChannelIdRef.current !== channelId) {
      trackedChannelIdRef.current = channelId;
      trackedRunningIdRef.current = runningRun?.id ?? null;
      setCelebratingRunId(null);
      setRecentTerminalRunId(null);
      setDotWhisper(null);
      if (dotWhisperTimerRef.current !== null) {
        window.clearTimeout(dotWhisperTimerRef.current);
        dotWhisperTimerRef.current = null;
      }
      return;
    }
    const prevRunningId = trackedRunningIdRef.current;
    if (runningRun) {
      trackedRunningIdRef.current = runningRun.id;
      setCelebratingRunId(null);
      setRecentTerminalRunId(null);
      return;
    }
    if (prevRunningId) {
      trackedRunningIdRef.current = null;
      const finished = bundle?.snapshot.runs.find((r) => r.id === prevRunningId);
      if (finished?.status === "completed") {
        setCelebratingRunId(finished.id);
        const timer = window.setTimeout(() => {
          setCelebratingRunId((curr) => (curr === finished.id ? null : curr));
        }, 5200);
        return () => window.clearTimeout(timer);
      }
      if (finished && (finished.status === "failed" || finished.status === "stopped" || finished.status === "interrupted")) {
        setRecentTerminalRunId(finished.id);
        const timer = window.setTimeout(() => {
          setRecentTerminalRunId((curr) => (curr === finished.id ? null : curr));
        }, 9000);
        return () => window.clearTimeout(timer);
      }
    }
  }, [bundle?.snapshot.runs, channelId, runningRun]);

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
    bundle && !showOrgOnboarding && needsFirstAgent && section !== "settings" && section !== "tools",
  );

  const handleSelectOrg = useCallback(async (orgId: string) => {
    setOnboardingError("");
    setCreatingOrg(false);
    setXrayMatterId(null);
    setSelectedTaskId(null);
    setSidebarTaskId(null);
    setTaskAgentFilter("all");
    setTaskProjectFilter("all");
    setProjectWikiActive(false);
    setProjectToolsActive(false);
    setProjectToolsLaunchRequest(null);
    setWikiRevealRequest(null);
    setProjectModal(null);
    setActiveDocId(null);
    setDocSidebarVisible(false);
    setPartnerConfigMode(null);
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
      setSidebarTaskId(null);
      setTaskProjectFilter("all");
      setProjectModal(null);
      setActiveDocId(null);
      setDocSidebarVisible(false);
      setPartnerConfigMode(null);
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
    setSidebarTaskId(null);
    setTaskAgentFilter("all");
    setTaskProjectFilter("all");
    setProjectWikiActive(false);
    setProjectToolsActive(false);
    setProjectToolsLaunchRequest(null);
    setWikiRevealRequest(null);
    setProjectModal(null);
    setActiveDocId(null);
    setDocSidebarVisible(false);
    setPartnerConfigMode(null);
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
      const firstMofli = compilePartnerAppearance({
        preset: "gentleman",
        skin: "mofli-dough",
        color: payload.color || "violet",
        material: "velvet",
        eyes: "solid",
        temperament: "mellow",
      });
      const created = await workspaceRpc<AgentProfile>("agent_upsert", {
        orgId: activeOrg.id,
        name: payload.name,
        roleTitle: payload.roleTitle,
        description: payload.description,
        systemPrompt: payload.systemPrompt,
        runtimeProviderId: payload.runtimeProviderId,
        ...(payload.model?.trim() ? { runtimeOverride: { model: payload.model.trim() } } : {}),
        avatar: {
          icon: "sparkles",
          color: firstMofli.skin.colors.body || payload.color,
          mofli: firstMofli,
        },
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
    const knownAgents = bundle?.agents ?? [];
    const rawMentions = extractMentionTokens(text, knownAgents);
    const mentions = knownAgents.length > 0
      ? rawMentions.filter((token) => Boolean(resolveMentionToken(knownAgents, token)))
      : rawMentions;
    const channelOverrideSafetyMode = channelSafetyOverrides[targetChannelId];
    try {
      const attachments = await encodeDraftAttachments(payload.attachments);
      await invoke("agent_send", {
        request: {
          requestId: payload.requestId || crypto.randomUUID(),
          text,
          attachments,
          channelId: targetChannelId,
          mentions,
          ...(channelOverrideSafetyMode ? { executionSafetyMode: channelOverrideSafetyMode } : {}),
        },
      });
      chatScroll.scrollToBottom("instant");
      await loadBundle(targetChannelId);
      return true;
    } catch (failure) {
      setError(errorText(failure));
      return false;
    } finally {
      setSending(false);
    }
  }, [bundle?.agents, channelSafetyOverrides, chatScroll.scrollToBottom, loadBundle]);

  // Process incoming handoff target from ContextPanel / Quick Dispatch Bar
  useEffect(() => {
    let mounted = true;
    type DeepLinkCmd = { action: "task" | "run" | "open"; rawUrl: string; params: Record<string, string> };
    const handleDeepLink = async (cmd: DeepLinkCmd) => {
      if (!mounted || !cmd) return;
      const p = cmd.params ?? {};
      if (cmd.action === "open") {
        if (p.taskId) {
          setSelectedTaskId(p.taskId);
          setXrayMatterId(p.taskId);
          setSection("tasks");
          return;
        }
        if (p.settingsPage) {
          setSettingsPage(p.settingsPage as SettingsPageId);
          setSection("settings");
          return;
        }
        if (p.section) {
          setSection(normalizeSection(p.section));
        }
        return;
      }
      if (cmd.action === "task") {
        const text = (p.text || "").trim();
        if (!text) return;
        try {
          const created = await workspaceRpc<MatterSummary>("matter_create", {
            ...(activeOrgId ? { orgId: activeOrgId } : {}),
            ...(p.project ? { projectId: p.project } : {}),
            ...(p.agent ? { ownerAgentId: p.agent } : {}),
            requestId: crypto.randomUUID(),
            title: (p.title || text.split(/\r?\n/)[0] || "外部派发任务").slice(0, 80),
            text,
          });
          await loadBundle();
          if (created?.task?.id) {
            setSelectedTaskId(created.task.id);
            setXrayMatterId(created.task.id);
          }
          setSection("tasks");
        } catch (failure) {
          setError(errorText(failure));
        }
        return;
      }
      if (cmd.action === "run") {
        const extraParams: Record<string, string> = {};
        for (const [k, v] of Object.entries(p)) {
          if (k.startsWith("param_")) extraParams[k.slice(6)] = v;
        }
        try {
          const res = await workspaceRpc<{ status: string; taskId?: string }>("automation_webhook_trigger", {
            ...(activeOrgId ? { orgId: activeOrgId } : {}),
            ...(p.project ? { projectId: p.project } : {}),
            ...(p.playbook ? { playbookSlug: p.playbook } : {}),
            ...(p.tool ? { toolSlug: p.tool } : {}),
            ...(p.text ? { text: p.text } : {}),
            params: extraParams,
          });
          await loadBundle();
          if (res?.taskId) {
            setSelectedTaskId(res.taskId);
            setXrayMatterId(res.taskId);
            setSection("tasks");
          } else if (p.tool) {
            setSection("tools");
          }
        } catch (failure) {
          setError(errorText(failure));
        }
      }
    };

    void invoke<DeepLinkCmd | null>("take_pending_deep_link")
      .then((pending) => {
        if (mounted && pending) void handleDeepLink(pending);
      })
      .catch(() => {});

    const sub = listen<DeepLinkCmd>("keyline-deep-link", (event) => {
      if (mounted && event.payload) void handleDeepLink(event.payload);
    });
    void sub.catch(() => {});
    return () => {
      mounted = false;
      void sub.then((fn) => fn()).catch(() => {});
    };
  }, [activeOrgId, loadBundle]);

  // Process incoming handoff target from ContextPanel / Quick Dispatch Bar
  useEffect(() => {
    if (!pendingTarget || !bundle) return;
    const target = pendingTarget;
    setPendingTarget(null);
    void (async () => {
      if (target.section === "browser" || target.browserTabId) {
        openEmbeddedBrowserRef.current({
          tabId: target.browserTabId,
          taskId: target.taskId,
          channelId: target.channelId,
          agentId: target.agentId,
        });
        return;
      }
      if (target.toolId) {
        setActiveMicroToolId(target.toolId);
        return;
      }
      if (target.taskId) {
        setSelectedTaskId(target.taskId);
        setXrayMatterId(target.taskId);
        setSection("tasks");
        return;
      }
      if (target.settingsPage) {
        setSettingsPage(target.settingsPage);
        setSection("settings");
        if (target.openRuntimeInstallModal) {
          runtimeInstallManager.openModal();
        }
        return;
      }
      if (target.section) {
        const nextSection = normalizeSection(target.section);
        if (target.section === "inbox") {
          setXrayMatterId(null);
          setSelectedTaskId(null);
          setTaskWorkbenchView("my_turn");
          setTasksRailRevealSeq((n) => n + 1);
        } else if (nextSection === "tasks") {
          setTaskWorkbenchView("my_turn");
          setTasksRailRevealSeq((n) => n + 1);
        }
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
          text: draftText.trim()
            ? (prev.text.trim() ? `${prev.text.trimEnd()}\n\n${draftText}` : draftText)
            : prev.text,
          attachments: [...prev.attachments, ...incomingAttachments],
        }));
        requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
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

  const [catalogSkills, setCatalogSkills] = useState<
    { id: string; name: string; description: string; enabled: boolean; source?: "builtin" | "custom" }[]
  >([]);
  const workspaceFileSearchCacheRef = useRef<Map<string, { at: number; entries: WorkspaceFileEntry[] }>>(
    new Map(),
  );

  useLayoutEffect(() => {
    if (modal === "task" && !taskModalClosing) {
      requestAnimationFrame(() => {
        const el = taskComposerRef.current;
        if (!el) return;
        el.focus({ preventScroll: true });
        const end = el.value.length;
        el.setSelectionRange(end, end);
      });
    }
  }, [modal, taskModalClosing]);

  useEffect(() => () => {
    if (taskModalCloseTimerRef.current !== null) {
      window.clearTimeout(taskModalCloseTimerRef.current);
      taskModalCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if ((section !== "chat" || partnerConfigMode !== null) && modal !== "task") return;
    let alive = true;
    void workspaceRpc<{ id: string; name: string; description: string; enabled: boolean }[]>("skills_list")
      .then((list) => {
        if (alive && Array.isArray(list)) setCatalogSkills(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [section, partnerConfigMode, activeOrgId, modal]);

  const taskSlashCommands = useMemo(
    () => BUILTIN_SLASH_COMMANDS.filter((cmd) => cmd.id === "plan" || cmd.id === "review"),
    [],
  );

  const availableComposerSkills = useMemo<ComposerSkillItem[]>(() => {
    const boundSet = new Set(primaryAgent?.skillIds ?? []);
    return catalogSkills
      .filter((s) => s.enabled || boundSet.has(s.id))
      .map((s) => ({
        id: s.id,
        name: s.name || s.id,
        description: s.description || "",
        enabled: s.enabled,
        bound: boundSet.has(s.id) || s.source === "builtin",
      }))
      .sort((a, b) => Number(Boolean(b.bound)) - Number(Boolean(a.bound)) || a.name.localeCompare(b.name, "zh-CN"));
  }, [catalogSkills, primaryAgent?.skillIds]);

  const searchAgentWorkspaceFiles = useCallback(
    async (agentId: string | undefined, query: string): Promise<WorkspaceFileEntry[]> => {
      if (!agentId) return [];
      const key = `${agentId}::${query.trim().toLowerCase()}`;
      const cached = workspaceFileSearchCacheRef.current.get(key);
      const now = Date.now();
      if (cached && now - cached.at < 4_000) {
        return cached.entries;
      }
      const res = await workspaceRpc<WorkspaceFileSearchResult>("workspace_files_search", {
        scope: "agent",
        agentId,
        query,
        limit: 20,
      });
      const entries = Array.isArray(res?.entries) ? res.entries : [];
      if (workspaceFileSearchCacheRef.current.size > 60) {
        workspaceFileSearchCacheRef.current.clear();
      }
      workspaceFileSearchCacheRef.current.set(key, { at: now, entries });
      return entries;
    },
    [],
  );

  const handleSearchWorkspaceFiles = useCallback(
    (query: string) => searchAgentWorkspaceFiles(primaryAgent?.id, query),
    [searchAgentWorkspaceFiles, primaryAgent?.id],
  );

  const taskTargetAgent = useMemo(
    () => (taskAssigneeId ? agentsById.get(taskAssigneeId) : undefined) ?? primaryAgent ?? secretaryAgent,
    [taskAssigneeId, agentsById, primaryAgent, secretaryAgent],
  );

  const taskComposerSkills = useMemo<ComposerSkillItem[]>(() => {
    const boundSet = new Set(taskTargetAgent?.skillIds ?? []);
    return catalogSkills
      .filter((s) => s.enabled || boundSet.has(s.id))
      .map((s) => ({
        id: s.id,
        name: s.name || s.id,
        description: s.description || "",
        enabled: s.enabled,
        bound: boundSet.has(s.id) || s.source === "builtin",
      }))
      .sort((a, b) => Number(Boolean(b.bound)) - Number(Boolean(a.bound)) || a.name.localeCompare(b.name, "zh-CN"));
  }, [catalogSkills, taskTargetAgent?.skillIds]);

  const handleSearchTaskWorkspaceFiles = useCallback(
    (query: string) => searchAgentWorkspaceFiles(taskTargetAgent?.id, query),
    [searchAgentWorkspaceFiles, taskTargetAgent?.id],
  );

  const executeSlashAction = async (command: ComposerSlashCommand, remainingText = "") => {
    const body = remainingText.trim();
    switch (command.id) {
      case "new":
        if (canRestart) {
          await handleRestartChannel();
        } else {
          showDotWhisper("当前对话已经是全新上下文啦");
        }
        return;
      case "task":
        openNewTaskModal(primaryAgent?.id, body);
        return;
      case "schedule":
        openNewScheduleModal(primaryAgent?.id, body);
        return;
      case "files":
        setWorkspaceSidebarTab("files");
        setDocSidebarVisible(true);
        return;
      case "config":
        if (primaryAgent) {
          setPartnerConfigMode({ mode: "edit", agentId: primaryAgent.id });
        }
        return;
      default:
        return;
    }
  };

  const agentPlaybooks = useMemo(
    () => (bundle?.quickActions ?? []).filter((qa) => qa.kind === "agent_prompt" && Boolean(qa.promptTemplate?.trim())),
    [bundle?.quickActions],
  );

  const runRenderedPlaybook = async (
    renderedText: string,
    mode: QuickActionRunMode,
    playbook: QuickAction,
  ) => {
    const cleanText = renderedText.trim();
    if (!cleanText) return;
    const pbProject = playbook.projectId ? projects.find((p) => p.id === playbook.projectId) : undefined;
    const projectDefaultAgent = pbProject?.defaultAgentId ? agentsById.get(pbProject.defaultAgentId) : undefined;
    const targetAgent = (playbook.agentId ? agentsById.get(playbook.agentId) : undefined)
      ?? projectDefaultAgent
      ?? primaryAgent;
    if (mode === "task") {
      try {
        const created = await workspaceRpc<MatterSummary>("matter_create", {
          ...(activeOrgId ? { orgId: activeOrgId } : {}),
          ...(pbProject ? { projectId: pbProject.id } : {}),
          requestId: crypto.randomUUID(),
          title: playbook.title.slice(0, 60),
          text: cleanText,
          ...(currentChannel?.id ? { channelId: currentChannel.id } : {}),
          ...(targetAgent?.id ? { ownerAgentId: targetAgent.id } : {}),
        });
        if (pbProject) {
          setTaskProjectFilter(pbProject.id);
        }
        setProjectWikiActive(false);
        setProjectToolsActive(false);
        setSelectedTaskId(created.task.id);
        setXrayMatterId(created.task.id);
        setSection("tasks");
        await loadBundle();
        await loadMatterXray(created.task.id);
      } catch (failure) {
        setError(errorText(failure));
      }
      return;
    }

    setSection("chat");
    setPartnerConfigMode(null);
    let targetChannelId = currentChannel?.id;
    if (targetAgent && targetAgent.id !== primaryAgent?.id) {
      try {
        const chId = await ensureDirectChannel(targetAgent);
        if (chId) targetChannelId = chId;
      } catch (failure) {
        setError(errorText(failure));
        return;
      }
    }
    if (!targetChannelId) return;
    await sendPayload({ ...emptyAgentDraft(), text: cleanText }, targetChannelId);
  };

  const triggerPlaybook = (playbook: QuickAction, trailingBody = "") => {
    const template = playbook.promptTemplate ?? "";
    const vars = extractPlaybookVariables(template);
    const trimmed = trailingBody.trim();
    if (vars.length > 1 || (vars.length === 1 && !trimmed)) {
      setPendingPlaybookRun({ playbook, trailingBody: trimmed });
      return;
    }
    const rendered = applyPlaybookVariables(template, {}, trimmed);
    void runRenderedPlaybook(rendered, playbook.defaultMode === "task" ? "task" : "chat", playbook);
  };

  const openSavePlaybookEditor = (title: string, promptTemplate: string, agentId?: string, defaultMode: QuickActionRunMode = "chat") => {
    setPlaybookEditorDraft({
      title: title.trim().slice(0, 40),
      promptTemplate: promptTemplate.trim(),
      agentId,
      defaultMode,
    });
  };

  const handleDistillMatterPlaybook = async (taskId: string, fallbackTitle: string, fallbackPrompt: string, fallbackAgentId?: string) => {
    try {
      const res = await workspaceRpc<{
        target: "playbook";
        draft: {
          title: string;
          slashSlug: string;
          description: string;
          promptTemplate: string;
          defaultMode: QuickActionRunMode;
          agentId?: string;
        };
      }>("matter_distill_draft", { taskId, target: "playbook" });
      setPlaybookEditorDraft({
        title: res.draft.title,
        slashSlug: res.draft.slashSlug,
        description: res.draft.description,
        promptTemplate: res.draft.promptTemplate,
        defaultMode: res.draft.defaultMode,
        agentId: res.draft.agentId ?? fallbackAgentId,
      });
    } catch {
      openSavePlaybookEditor(fallbackTitle, fallbackPrompt, fallbackAgentId, "task");
    }
  };

  const handleDistillMatterMicroTool = async (taskId: string) => {
    try {
      const res = await workspaceRpc<{
        target: "micro_tool";
        draft: VibeMicroToolDraft;
      }>("matter_distill_draft", { taskId, target: "micro_tool" });
      const created = await workspaceRpc<ToolRegistryRecord>("micro_tool_publish", {
        slug: `${res.draft.slug}-${Date.now().toString(36).slice(-4)}`,
        title: res.draft.title,
        description: res.draft.description,
        permissions: res.draft.permissions,
        inputSchema: res.draft.inputSchema ?? { type: "object", properties: {} },
        code: res.draft.code,
      });
      await loadBundle();
      setActiveMicroToolId(created.id);
      setSection("tools");
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleComposerSubmit = async (submission: AgentDraft) => {
    if (sending || !currentChannel) return;

    let activeCommand = submission.command ?? null;
    let activeSkills = [...(submission.skills ?? [])];
    let bodyText = submission.text;

    // Support direct keyboard typing of `/command [body]`, `/<playbook-slug> [body]`, or `/<skill-id> [body]`
    if (!activeCommand && bodyText.trim().startsWith("/")) {
      const parsed = parseLeadingSlashInput(bodyText, availableComposerSkills, BUILTIN_SLASH_COMMANDS);
      if (!parsed) {
        const pbMatch = bodyText.trim().match(/^\/([^\s/]+)(?:\s+([\s\S]*))?$/u);
        if (pbMatch?.[1]) {
          const token = pbMatch[1].trim().toLowerCase();
          const matchedPb = agentPlaybooks.find(
            (pb) => pb.slashSlug?.trim().toLowerCase() === token || pb.title.trim().toLowerCase() === token,
          );
          if (matchedPb) {
            updateDraft((current) => (current === submission ? emptyAgentDraft() : current));
            triggerPlaybook(matchedPb, (pbMatch[2] ?? "").trim());
            return;
          }
        }
      }
      if (parsed?.kind === "builtin") {
        if (parsed.command.kind === "action") {
          updateDraft((current) => (current === submission ? emptyAgentDraft() : current));
          await executeSlashAction(parsed.command, parsed.body);
          return;
        }
        if (!parsed.body && !parsed.command.allowEmptyBody && submission.attachments.length === 0) {
          updateDraft((current) => ({
            ...current,
            text: "",
            command: {
              id: parsed.command.id,
              label: parsed.command.label,
              title: parsed.command.title,
              placeholderHint: parsed.command.placeholderHint,
              allowEmptyBody: parsed.command.allowEmptyBody,
            },
            requestId: crypto.randomUUID(),
          }));
          return;
        }
        activeCommand = {
          id: parsed.command.id,
          label: parsed.command.label,
          title: parsed.command.title,
          placeholderHint: parsed.command.placeholderHint,
          allowEmptyBody: parsed.command.allowEmptyBody,
        };
        bodyText = parsed.body;
      } else if (parsed?.kind === "skill") {
        const already = activeSkills.some((s) => s.id === parsed.skill.id);
        if (!already) {
          activeSkills.push({
            id: parsed.skill.id,
            name: parsed.skill.name,
            description: parsed.skill.description,
          });
        }
        if (!parsed.body && submission.attachments.length === 0) {
          updateDraft((current) => ({
            ...current,
            text: "",
            skills: activeSkills,
            requestId: crypto.randomUUID(),
          }));
          return;
        }
        bodyText = parsed.body;
      }
    }

    const composedText = composeComposerPrompt({
      text: bodyText,
      command: activeCommand,
      skills: activeSkills,
      contextRefs: submission.contextRefs,
    });
    if (!composedText && submission.attachments.length === 0) return;

    const ok = await sendPayload({ ...submission, text: composedText }, currentChannel.id);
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
    try {
      await workspaceRpc<RuntimeProviderRecord[]>("runtime_discover");
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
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

  const openMatterXray = useCallback((
    rootTaskId: string,
    opts?: { approvalId?: string; documentId?: string; queueIds?: string[] },
  ) => {
    const matchedMatter = bundle?.matters?.find((m) => m.task.id === rootTaskId);
    if (
      matchedMatter
      && taskProjectFilter !== "all"
      && matchedMatter.task.projectId !== taskProjectFilter
    ) {
      setTaskProjectFilter(matchedMatter.task.projectId ?? "all");
    }
    setSelectedTaskId(rootTaskId);
    setXrayMatterId(rootTaskId);
    setTaskWorkbenchView("my_turn");
    setProjectWikiActive(false);
    setProjectToolsActive(false);
    setFocusedApprovalId(opts?.approvalId ?? null);
    setFocusedMatterDocId(opts?.documentId ?? null);
    setSection("tasks");
    void loadMatterXray(rootTaskId);
  }, [bundle?.matters, loadMatterXray, setSection, taskProjectFilter]);

  const openChannelTarget = useCallback((target: {
    channelId?: string;
    agentId?: string;
    approvalId?: string;
    documentId?: string;
  }) => {
    setPartnerConfigMode(null);
    setFocusedApprovalId(target.approvalId ?? null);
    setSection("chat");
    const openDocIfNeeded = () => {
      if (!target.documentId) return;
      setActiveDocId(target.documentId);
      setWorkspaceSidebarTab("files");
      setSidebarDocOpenSeq((n) => n + 1);
      setDocSidebarVisible(true);
    };
    if (target.channelId) {
      setChannelId(target.channelId);
      const ch = (bundle?.channels ?? []).find((c) => c.id === target.channelId);
      if (ch && isExternalChannel(ch) && ch.primaryAgentId) {
        setExpandedExtPartners((prev) => (prev[ch.primaryAgentId!] ? prev : { ...prev, [ch.primaryAgentId!]: true }));
      }
      openDocIfNeeded();
      return;
    }
    if (target.agentId) {
      const ag = agentsById.get(target.agentId);
      if (ag) {
        void ensureDirectChannel(ag).then(() => {
          openDocIfNeeded();
        });
        return;
      }
    }
    openDocIfNeeded();
  }, [agentsById, bundle?.channels, ensureDirectChannel, setChannelId, setDocSidebarVisible, setSection]);

  const openMatterInSidebar = useCallback((rootTaskId: string) => {
    setSidebarTaskId(rootTaskId);
    setSidebarTaskOpenSeq((n) => n + 1);
    setWorkspaceSidebarTab("tasks");
    setDocSidebarVisible(true);
  }, [setDocSidebarVisible]);

  const openToolInPartnerSidebar = useCallback((toolId: string) => {
    setPartnerSidebarToolId(toolId);
    setPartnerSidebarToolReloadSeq((n) => n + 1);
    setWorkspaceSidebarTab("tools");
    setDocSidebarVisible(true);
  }, [setDocSidebarVisible]);

  const openEmbeddedBrowser = useCallback((opts?: {
    tabId?: string;
    taskId?: string;
    rootTaskId?: string;
    channelId?: string;
    agentId?: string;
  }) => {
    const targetTabId = opts?.tabId?.trim() || undefined;
    if (targetTabId) {
      setPreferredBrowserTabId(targetTabId);
      void workspaceRpc<BrowserWorkspaceSnapshot>("browser_tab_activate", { tabId: targetTabId })
        .then((snap) => { if (snap && "tabs" in snap) setBrowserSnapshot(snap); })
        .catch(() => {});
    }
    const target = resolveBrowserTabConversationTarget(opts ?? {}, browserSnapshot?.tabs ?? []);
    if (target?.kind === "matter") {
      setPartnerConfigMode(null);
      setMatterBrowserReveal({
        matterId: target.taskId,
        ...(targetTabId ? { tabId: targetTabId } : {}),
        nonce: Date.now(),
      });
      openMatterXray(target.taskId);
      return;
    }
    if (target?.kind === "agent") {
      setXrayMatterId(null);
      setPartnerConfigMode(null);
      setSection("chat");
      if (target.channelId) {
        setChannelId(target.channelId);
      } else if (target.agentId) {
        const ag = agentsById.get(target.agentId);
        if (ag) void ensureDirectChannel(ag);
      }
      setWorkspaceSidebarTab("browser");
      setDocSidebarVisible(true);
      return;
    }
    if (section === "tasks" && xrayMatterId) {
      setMatterBrowserReveal({
        matterId: xrayMatterId,
        ...(targetTabId ? { tabId: targetTabId } : {}),
        nonce: Date.now(),
      });
      return;
    }
    setXrayMatterId(null);
    setPartnerConfigMode(null);
    setSection("chat");
    setWorkspaceSidebarTab("browser");
    setDocSidebarVisible(true);
  }, [
    agentsById,
    browserSnapshot?.tabs,
    ensureDirectChannel,
    openMatterXray,
    section,
    setChannelId,
    setDocSidebarVisible,
    setSection,
    xrayMatterId,
  ]);
  openEmbeddedBrowserRef.current = openEmbeddedBrowser;

  const prevSidebarAgentIdRef = useRef<string | undefined>(primaryAgent?.id);
  useEffect(() => {
    if (prevSidebarAgentIdRef.current !== primaryAgent?.id) {
      if (prevSidebarAgentIdRef.current !== undefined) {
        setSidebarTaskId(null);
        setPartnerSidebarToolId(null);
      }
      prevSidebarAgentIdRef.current = primaryAgent?.id;
    }
  }, [primaryAgent?.id]);

  useEffect(() => {
    if (section !== "tasks") return;
    const targetId = xrayMatterId ?? selectedTaskId ?? matters[0]?.task.id;
    if (targetId) void loadMatterXray(targetId);
  }, [section, xrayMatterId, selectedTaskId, matters, loadMatterXray]);

  const openExternalLinkImplRef = useRef<(url: string) => void>(() => {});
  openExternalLinkImplRef.current = (url: string) => {
    const internal = agentInternalLink(url);
    if (internal) {
      if (internal.kind === "agent") {
        const targetAgent = resolveAgentRef(bundle?.agents ?? [], internal.id);
        if (!targetAgent) {
          setError(`未找到伙伴「${internal.id}」。`);
          return;
        }
        setSection("chat");
        if (internal.view === "config") {
          setPartnerConfigMode({ mode: "edit", agentId: targetAgent.id });
          void ensureDirectChannel(targetAgent).catch((failure) => setError(errorText(failure)));
        } else {
          setPartnerConfigMode(null);
          if (internal.prefill) {
            updateDraft((prev) => ({ ...prev, text: internal.prefill! }));
          }
          void ensureDirectChannel(targetAgent)
            .then(() => {
              requestAnimationFrame(() => composerRef.current?.focus());
            })
            .catch((failure) => setError(errorText(failure)));
        }
        return;
      }
      if (internal.kind === "task") {
        if (section === "chat" && !partnerConfigMode) {
          openMatterInSidebar(internal.id);
        } else {
          openMatterXray(internal.id);
        }
        return;
      }
      if (internal.kind === "inbox") {
        setXrayMatterId(null);
        setSelectedTaskId(null);
        setTaskWorkbenchView("my_turn");
        setTasksRailRevealSeq((n) => n + 1);
        setSection("tasks");
        return;
      }
      if (internal.kind === "tool") {
        const dispatchToolDestination = (
          destination: ReturnType<typeof resolveToolInternalLinkDestination>,
        ) => {
          if (destination.kind === "partner_sidebar") {
            openToolInPartnerSidebar(destination.toolId);
            return;
          }
          if (destination.kind === "matter_sidebar") {
            setCompanionToolRequest({
              toolId: destination.toolId,
              ...(destination.projectId ? { projectId: destination.projectId } : {}),
              toggle: false,
              nonce: Date.now(),
            });
            return;
          }
          if (destination.kind === "project_tools") {
            setPartnerConfigMode(null);
            setTaskProjectFilter(destination.projectId);
            setTaskWorkbenchView("my_turn");
            setProjectWikiActive(false);
            setProjectToolsActive(true);
            setProjectToolsLaunchRequest({ toolId: destination.toolId, nonce: Date.now() });
            setTasksRailRevealSeq((n) => n + 1);
            setSection("tasks");
            return;
          }
          setSection("tools");
          if (destination.toolId) {
            setToolsLaunchRequest({ toolId: destination.toolId, nonce: Date.now() });
          }
        };

        const targetId = internal.id;
        if (!targetId) {
          dispatchToolDestination(resolveToolInternalLinkDestination({
            section,
            partnerConfigOpen: Boolean(partnerConfigMode),
            mountedMatterId: mountedMatterIdRef.current,
            projects,
          }));
          return;
        }
        const matchedTool = (bundle?.tools ?? []).find(
          (t) => t.id === targetId || t.slug === targetId,
        );
        if (matchedTool) {
          dispatchToolDestination(resolveToolInternalLinkDestination({
            toolId: targetId,
            matchedTool,
            section,
            partnerConfigOpen: Boolean(partnerConfigMode),
            mountedMatterId: mountedMatterIdRef.current,
            projects,
          }));
          return;
        }
        void loadBundle().then((fresh) => {
          const freshTools = fresh?.tools ?? [];
          const freshProjects = fresh?.projects ?? projects;
          const refreshedTool = freshTools.find(
            (t) => t.id === targetId || t.slug === targetId,
          );
          dispatchToolDestination(resolveToolInternalLinkDestination({
            toolId: targetId,
            matchedTool: refreshedTool,
            section: sectionRef.current,
            partnerConfigOpen: partnerConfigOpenRef.current,
            mountedMatterId: mountedMatterIdRef.current,
            projects: freshProjects,
          }));
        });
        return;
      }
      if (internal.kind === "tool_new") {
        const matchedAgent = internal.agentId
          ? resolveAgentRef(bundle?.agents ?? [], internal.agentId)
          : undefined;
        if (internal.taskId && !internal.brief) {
          void handleDistillMatterMicroTool(internal.taskId);
          return;
        }
        const combinedBrief = internal.title && internal.brief && !internal.brief.includes(internal.title)
          ? `${internal.title}：${internal.brief}`
          : (internal.brief || internal.title || "");
        openNewMicroToolTask({
          brief: combinedBrief,
          sourceContext: internal.sourceContext,
          authorAgentId: matchedAgent?.id ?? primaryAgent?.id,
        });
        return;
      }
      if (internal.kind === "playbook_new") {
        const matchedAgent = internal.agentId
          ? resolveAgentRef(bundle?.agents ?? [], internal.agentId)
          : undefined;
        if (internal.taskId && !internal.prompt) {
          void handleDistillMatterPlaybook(
            internal.taskId,
            internal.title ?? "常用流程",
            internal.description ?? "",
            matchedAgent?.id ?? primaryAgent?.id,
          );
          return;
        }
        setPlaybookEditorDraft({
          title: (internal.title ?? "").slice(0, 40),
          ...(internal.slashSlug ? { slashSlug: internal.slashSlug } : {}),
          ...(internal.description ? { description: internal.description } : {}),
          promptTemplate: internal.prompt ?? "",
          defaultMode: internal.defaultMode ?? (internal.taskId ? "task" : "chat"),
          agentId: matchedAgent?.id ?? primaryAgent?.id,
        });
        return;
      }
      if (internal.kind === "schedule_new") {
        const matchedAgent = internal.agentId
          ? resolveAgentRef(bundle?.agents ?? [], internal.agentId)
          : undefined;
        const base = defaultScheduleDraftTiming();
        setEditingScheduleId(null);
        setSchedTitle(internal.title ?? "");
        setSchedText(internal.text ?? "");
        setSchedTiming({
          ...base,
          ...(internal.cadence ? { cadence: internal.cadence } : {}),
          ...(internal.time ? { timeOfDay: internal.time } : {}),
          ...(internal.weekday !== undefined ? { weekday: internal.weekday } : {}),
        });
        setSchedAgentId(matchedAgent?.id ?? primaryAgent?.id ?? secretaryAgent?.id ?? bundle?.agents?.[0]?.id ?? "");
        setModal("schedule");
        return;
      }
      if (internal.kind === "artifact") {
        void invoke<Artifact>("agent_artifact_get", { id: internal.id })
          .then((file) => setChatPreviewArtifact(file))
          .catch((failure) => setError(errorText(failure)));
        return;
      }
      return;
    }
    void invoke("agent_open_link", { url }).catch((failure) => setError(errorText(failure)));
  };

  const openExternalLink = useCallback((url: string) => {
    openExternalLinkImplRef.current(url);
  }, []);

  const resolveApproval = async (
    approvalId: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
    extra?: ApprovalResolveExtra,
  ) => {
    try {
      await workspaceRpc("approval_resolve", {
        approvalId,
        status,
        ...(chosenOptionId ? { chosenOptionId } : {}),
        ...(note ? { note } : {}),
        ...(extra?.rememberPreference ? { rememberPreference: true } : {}),
        ...(extra?.preferenceText ? { preferenceText: extra.preferenceText } : {}),
      });
      await loadBundle();
      if (selectedTaskId) await loadMatterXray(selectedTaskId);
      if (sidebarTaskId && sidebarTaskId !== selectedTaskId) await loadMatterXray(sidebarTaskId);
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  useEffect(() => {
    const onSecretSubmitted = (event: Event) => {
      const detail = (event as CustomEvent<{ rootTaskId?: string }>).detail;
      void loadBundle();
      if (detail?.rootTaskId) {
        void loadMatterXray(detail.rootTaskId);
      } else if (selectedTaskId) {
        void loadMatterXray(selectedTaskId);
      }
      if (sidebarTaskId && sidebarTaskId !== selectedTaskId && sidebarTaskId !== detail?.rootTaskId) {
        void loadMatterXray(sidebarTaskId);
      }
    };
    window.addEventListener("keyline:secret-approval-submitted", onSecretSubmitted);
    return () => window.removeEventListener("keyline:secret-approval-submitted", onSecretSubmitted);
  }, [loadBundle, loadMatterXray, selectedTaskId, sidebarTaskId]);

  const handleSetMatterSafetyMode = useCallback(async (
    matterId: string,
    mode: ExecutionSafetyMode | null,
  ) => {
    setError("");
    setOptimisticTaskSafetyOverrides((prev) => ({ ...prev, [matterId]: mode }));
    try {
      const updated = await workspaceRpc<MatterSummary>("matter_set_safety_mode", {
        taskId: matterId,
        executionSafetyMode: mode,
      });
      setXrayByMatter((prev) => {
        const next = { ...prev };
        for (const key of [matterId, updated.task.id]) {
          const existing = next[key];
          if (existing) {
            next[key] = { ...existing, matter: updated };
          }
        }
        return next;
      });
      await loadBundle();
      setOptimisticTaskSafetyOverrides((prev) => {
        if (prev[matterId] !== mode) return prev;
        const next = { ...prev };
        delete next[matterId];
        return next;
      });
    } catch (failure) {
      setOptimisticTaskSafetyOverrides((prev) => {
        if (prev[matterId] !== mode) return prev;
        const next = { ...prev };
        delete next[matterId];
        return next;
      });
      setError(errorText(failure));
    }
  }, [loadBundle]);

  const handleSetPartnerDefaultSafetyMode = useCallback(async (
    agent: AgentProfile,
    mode: ExecutionSafetyMode,
    scope?: { channelId?: string; taskId?: string },
  ) => {
    if (savingPartnerSafetyMode) return;
    setSavingPartnerSafetyMode(true);
    setError("");
    try {
      await workspaceRpc<AgentProfile>("agent_upsert", {
        id: agent.id,
        slug: agent.slug,
        ...(agent.orgId ? { orgId: agent.orgId } : {}),
        name: agent.name,
        roleTitle: agent.roleTitle,
        ...(agent.reportsToAgentId ? { reportsToAgentId: agent.reportsToAgentId } : {}),
        description: agent.description,
        runtimeProviderId: agent.runtimeProviderId,
        ...(agent.runtimeOverride ? { runtimeOverride: agent.runtimeOverride } : {}),
        ...(agent.defaultCwd ? { defaultCwd: agent.defaultCwd } : {}),
        workspacePolicy: agent.workspacePolicy,
        executionSafetyMode: mode,
        ...(agent.monthlyBudgetUsd !== undefined ? { monthlyBudgetUsd: agent.monthlyBudgetUsd } : {}),
        memoryMode: agent.memoryMode,
        systemPrompt: agent.systemPrompt,
        ...(agent.contextRules ? { contextRules: agent.contextRules } : {}),
        skillIds: agent.skillIds,
        extensionIds: agent.extensionIds,
        mcpPolicy: agent.mcpPolicy,
        avatar: agent.avatar,
        maxConcurrency: agent.maxConcurrency,
        isSecretary: Boolean(agent.isSecretary),
      });
      if (scope?.channelId) setChannelSafetyOverride(scope.channelId, null);
      if (scope?.taskId) {
        const updated = await workspaceRpc<MatterSummary>("matter_set_safety_mode", {
          taskId: scope.taskId,
          executionSafetyMode: null,
        });
        setXrayByMatter((prev) => {
          const next = { ...prev };
          for (const key of [scope.taskId!, updated.task.id]) {
            const existing = next[key];
            if (existing) next[key] = { ...existing, matter: updated };
          }
          return next;
        });
        setOptimisticTaskSafetyOverrides((prev) => {
          if (!Object.prototype.hasOwnProperty.call(prev, scope.taskId!)) return prev;
          const next = { ...prev };
          delete next[scope.taskId!];
          return next;
        });
      }
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSavingPartnerSafetyMode(false);
    }
  }, [loadBundle, savingPartnerSafetyMode, setChannelSafetyOverride]);

  const handleInstructMatter = async (
    rootTaskId: string,
    instruction: string,
    attachments: AgentDraftAttachment[] = [],
    deliveryMode?: MatterInstructionDeliveryMode,
  ) => {
    try {
      const encoded = attachments.length > 0 ? await encodeDraftAttachments(attachments) : [];
      const hasOptimisticSafety = Object.prototype.hasOwnProperty.call(optimisticTaskSafetyOverrides, rootTaskId);
      const xray = await workspaceRpc<MatterXray>("matter_instruct", {
        taskId: rootTaskId,
        instruction,
        ...(deliveryMode ? { deliveryMode } : {}),
        ...(encoded.length > 0 ? { attachments: encoded } : {}),
        ...(hasOptimisticSafety ? { executionSafetyMode: optimisticTaskSafetyOverrides[rootTaskId] ?? null } : {}),
      });
      setXrayByMatter((prev) => ({ ...prev, [xray.matter.task.id]: xray, [rootTaskId]: xray }));
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
      throw failure;
    }
  };

  const handlePrioritizeFollowup = async (followupTaskId: string, rootTaskId: string) => {
    try {
      const xray = await workspaceRpc<MatterXray>("matter_prioritize_followup", {
        taskId: followupTaskId,
      });
      setXrayByMatter((prev) => ({ ...prev, [xray.matter.task.id]: xray, [rootTaskId]: xray }));
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleCancelFollowup = async (followupTaskId: string, rootTaskId: string) => {
    try {
      const xray = await workspaceRpc<MatterXray>("matter_cancel_followup", {
        taskId: followupTaskId,
      });
      setXrayByMatter((prev) => ({ ...prev, [xray.matter.task.id]: xray, [rootTaskId]: xray }));
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const advanceNextPendingMatter = useCallback((handledTaskId: string): boolean => {
    const activeId = xrayMatterId ?? selectedTaskId;
    if (activeId !== handledTaskId) return false;
    const prevMatter = matters.find((m) => m.task.id === handledTaskId);
    if (!prevMatter || resolveMatterDisposition(prevMatter) !== "needs_action") return false;
    const nextPending = partitionMyTurnMatters(matters).allMyTurn.find((m) => m.task.id !== handledTaskId);
    if (!nextPending) return false;
    setSelectedTaskId(nextPending.task.id);
    setXrayMatterId(nextPending.task.id);
    void loadMatterXray(nextPending.task.id);
    return true;
  }, [loadMatterXray, matters, selectedTaskId, xrayMatterId]);

  const handleMarkMatterViewed = useCallback((rootTaskId: string) => {
    const now = Date.now();
    setBundle((prev) => {
      if (!prev?.matters?.length) return prev;
      return {
        ...prev,
        matters: prev.matters.map((m) => (
          m.task.id === rootTaskId
            ? { ...m, lastViewedAt: Math.max(m.lastViewedAt ?? 0, now) }
            : m
        )),
      };
    });
    setXrayByMatter((prev) => {
      const existing = prev[rootTaskId];
      if (!existing) return prev;
      return {
        ...prev,
        [rootTaskId]: {
          ...existing,
          matter: {
            ...existing.matter,
            lastViewedAt: Math.max(existing.matter.lastViewedAt ?? 0, now),
          },
        },
      };
    });
    void workspaceRpc<MatterSummary | null>("matter_mark_viewed", { taskId: rootTaskId })
      .then((updated) => {
        if (!updated) return;
        setBundle((prev) => {
          if (!prev?.matters?.length) return prev;
          return {
            ...prev,
            matters: prev.matters.map((m) => (m.task.id === updated.task.id ? updated : m)),
          };
        });
      })
      .catch(() => {});
  }, []);

  const handleSetMatterDisposition = useCallback(async (
    rootTaskId: string,
    disposition: MatterDisposition,
    waitingMeta?: MatterWaitingMeta,
  ) => {
    try {
      const updated = await workspaceRpc<MatterSummary>("matter_set_disposition", {
        taskId: rootTaskId,
        disposition,
        ...(waitingMeta ? { waitingMeta } : {}),
      });
      setBundle((prev) => {
        if (!prev?.matters) return prev;
        return {
          ...prev,
          matters: prev.matters.map((m) => (m.task.id === updated.task.id ? updated : m)),
        };
      });
      await loadBundle();
      if (disposition === "closed") {
        showDotWhisper("任务已完成");
      } else if (disposition === "waiting") {
        showDotWhisper("已移入「等待中」");
      } else if (disposition === "needs_action") {
        showDotWhisper("已移回「待我处理」");
      }
      const advanced = (disposition === "closed" || disposition === "waiting")
        ? advanceNextPendingMatter(rootTaskId)
        : false;
      if (!advanced && (xrayMatterId === rootTaskId || selectedTaskId === rootTaskId)) {
        await loadMatterXray(rootTaskId);
      }
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [advanceNextPendingMatter, loadBundle, loadMatterXray, selectedTaskId, showDotWhisper, xrayMatterId]);

  const handleTriggerMatterNextAction = useCallback(async (rootTaskId: string, actionId: string) => {
    try {
      const res = await workspaceRpc<{
        kind: "closed" | "waiting" | "followup";
        matter?: MatterSummary;
        xray?: MatterXray;
      }>("matter_trigger_next_action", {
        taskId: rootTaskId,
        actionId,
      });
      if (res?.xray) {
        setXrayByMatter((prev) => ({ ...prev, [res.xray!.matter.task.id]: res.xray!, [rootTaskId]: res.xray! }));
      }
      await loadBundle();
      const isResumeInterrupted = actionId === "resume-interrupted";
      if (res?.kind === "closed") {
        showDotWhisper("任务已完成");
      } else if (res?.kind === "waiting") {
        showDotWhisper("已移入「等待中」");
      } else if (isResumeInterrupted) {
        showDotWhisper("已继续运行任务");
      } else {
        showDotWhisper("已把下一步交给伙伴推进");
      }
      const advanced = isResumeInterrupted ? false : advanceNextPendingMatter(rootTaskId);
      if (!advanced && (xrayMatterId === rootTaskId || selectedTaskId === rootTaskId) && !res?.xray) {
        await loadMatterXray(rootTaskId);
      }
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [advanceNextPendingMatter, loadBundle, loadMatterXray, selectedTaskId, showDotWhisper, xrayMatterId]);

  const handleRetryMatterWithRuntime = useCallback(async (rootTaskId: string, runtimeProviderId: string) => {
    try {
      const xray = await workspaceRpc<MatterXray>("matter_retry_with_runtime", {
        taskId: rootTaskId,
        runtimeProviderId,
      });
      if (xray) {
        setXrayByMatter((prev) => ({ ...prev, [xray.matter.task.id]: xray, [rootTaskId]: xray }));
      }
      await loadBundle();
      const targetName = providersById.get(runtimeProviderId)?.name ?? "备选引擎";
      showDotWhisper(`已切换至 ${targetName} 重新推进`);
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadBundle, providersById, showDotWhisper]);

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

  const openCreatePartner = () => {
    setModal("create-partner");
  };

  const closeNewTaskModal = useCallback(() => {
    if (submittingTask || taskModalClosing) return;
    if (taskModalCloseTimerRef.current !== null) {
      window.clearTimeout(taskModalCloseTimerRef.current);
      taskModalCloseTimerRef.current = null;
    }
    const reducedMotion = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      setModal((current) => (current === "task" ? null : current));
      return;
    }
    setTaskModalClosing(true);
    taskModalCloseTimerRef.current = window.setTimeout(() => {
      taskModalCloseTimerRef.current = null;
      setModal((current) => (current === "task" ? null : current));
      setTaskModalClosing(false);
    }, 155);
  }, [submittingTask, taskModalClosing]);

  const projects = useMemo(() => bundle?.projects ?? [], [bundle?.projects]);
  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);
  const archivedProjects = useMemo(() => projects.filter((p) => p.archived), [projects]);
  const activeProjectIds = useMemo(() => activeProjects.map((p) => p.id), [activeProjects]);

  const handleBootstrapProject = useCallback(async (project: TaskProject) => {
    try {
      const created = await workspaceRpc<MatterSummary>("project_bootstrap_task", {
        projectId: project.id,
      });
      await loadBundle();
      setTaskProjectFilter(project.id);
      setTaskAgentFilter("all");
      setTaskWorkbenchView("my_turn");
      setProjectWikiActive(false);
      setProjectToolsActive(false);
      if (created?.task?.id) {
        setSelectedTaskId(created.task.id);
        setXrayMatterId(created.task.id);
        void loadMatterXray(created.task.id);
      }
      setTasksRailRevealSeq((n) => n + 1);
      setSection("tasks");
      showDotWhisper(`已发起「${project.name}」AI 初始化任务`);
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadBundle, loadMatterXray, setSection, showDotWhisper]);

  const handleSaveProject = useCallback(async (
    input: TaskProjectInput,
    options?: { runBootstrap?: boolean },
  ) => {
    try {
      const saved = await workspaceRpc<TaskProject>("project_upsert", {
        ...input,
        ...(activeOrgId && !input.orgId ? { orgId: activeOrgId } : {}),
      });
      if (!input.id) {
        const assignMatterId = projectModal?.mode === "create" ? projectModal.assignMatterId : undefined;
        let assignedExistingMatter = false;
        if (assignMatterId) {
          try {
            await workspaceRpc<MatterSummary>("matter_set_project", {
              taskId: assignMatterId,
              projectId: saved.id,
            });
            assignedExistingMatter = true;
          } catch {
            // Keep project creation successful even if the source task no longer exists.
          }
        }
        let bootstrapFailure = "";
        if (options?.runBootstrap) {
          try {
            const created = await workspaceRpc<MatterSummary>("project_bootstrap_task", {
              projectId: saved.id,
            });
            await loadBundle();
            setTaskProjectFilter(saved.id);
            setTaskAgentFilter("all");
            setTaskWorkbenchView("my_turn");
            setProjectWikiActive(false);
            setProjectToolsActive(false);
            if (created?.task?.id) {
              setSelectedTaskId(created.task.id);
              setXrayMatterId(created.task.id);
              void loadMatterXray(created.task.id);
            } else {
              setSelectedTaskId(null);
              setXrayMatterId(null);
            }
            setTasksRailRevealSeq((n) => n + 1);
            setSection("tasks");
            showDotWhisper(
              assignedExistingMatter
                ? `已创建项目「${saved.name}」，移入任务并启动 AI 初始化`
                : `已创建项目「${saved.name}」并启动 AI 初始化任务`,
            );
            return;
          } catch (bootstrapErr) {
            bootstrapFailure = errorText(bootstrapErr);
          }
        }
        await loadBundle();
        setTaskProjectFilter(saved.id);
        setTaskAgentFilter("all");
        setTaskWorkbenchView("my_turn");
        setProjectWikiActive(false);
        setProjectToolsActive(false);
        if (assignedExistingMatter && assignMatterId) {
          setSelectedTaskId(assignMatterId);
          setXrayMatterId(assignMatterId);
          void loadMatterXray(assignMatterId);
        } else {
          setSelectedTaskId(null);
          setXrayMatterId(null);
        }
        setSection("tasks");
        if (bootstrapFailure) {
          setError(`项目「${saved.name}」已创建，但启动 AI 初始化失败：${bootstrapFailure}`);
        } else {
          showDotWhisper(
            assignedExistingMatter
              ? `已创建项目「${saved.name}」并移入该任务`
              : `已创建项目「${saved.name}」，已初始化 AGENTS.md`,
          );
        }
      } else {
        await loadBundle();
        showDotWhisper(`已保存项目「${saved.name}」`);
      }
    } catch (failure) {
      setError(errorText(failure));
      throw failure;
    }
  }, [activeOrgId, loadBundle, loadMatterXray, projectModal, setSection, showDotWhisper]);

  const handleReorderProjects = useCallback((nextIds: string[]) => {
    const seq = ++projectReorderSeqRef.current;
    bundleSyncEpochRef.current += 1;
    setBundle((prev) => {
      if (!prev) return prev;
      const existingProjects = prev.projects ?? [];
      const byId = new Map(existingProjects.map((p) => [p.id, p]));
      const nextActive: TaskProject[] = [];
      const seen = new Set<string>();
      for (const id of nextIds) {
        const found = byId.get(id);
        if (found && !found.archived) {
          seen.add(id);
          nextActive.push(found);
        }
      }
      for (const p of existingProjects) {
        if (!p.archived && !seen.has(p.id)) nextActive.push(p);
      }
      const archived = existingProjects.filter((p) => p.archived);
      return {
        ...prev,
        projects: [...nextActive.map((p, idx) => ({ ...p, sortOrder: idx })), ...archived],
      };
    });
    void workspaceRpc<TaskProject[]>("projects_reorder", {
      projectIds: nextIds,
      ...(activeOrgId ? { orgId: activeOrgId } : {}),
    })
      .then((reordered) => {
        if (seq !== projectReorderSeqRef.current) return;
        setBundle((prev) => (prev ? { ...prev, projects: reordered } : prev));
      })
      .catch((failure) => {
        if (seq !== projectReorderSeqRef.current) return;
        setError(errorText(failure));
        void loadBundle();
      });
  }, [activeOrgId, loadBundle]);

  const projectDrag = usePartnerListDragReorder({
    orderedIds: activeProjectIds,
    enabled: activeProjects.length > 1,
    onReorder: handleReorderProjects,
  });

  const handleToggleProjectArchived = useCallback(async (project: TaskProject) => {
    try {
      const nextArchived = !project.archived;
      await workspaceRpc<TaskProject>("project_set_archived", {
        projectId: project.id,
        archived: nextArchived,
      });
      await loadBundle();
      showDotWhisper(nextArchived ? `已归档项目「${project.name}」` : `已恢复项目「${project.name}」`);
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadBundle, showDotWhisper]);

  const handleDeleteProject = useCallback(async (project: TaskProject) => {
    try {
      await workspaceRpc("project_delete", { projectId: project.id });
      if (taskProjectFilter === project.id) {
        setTaskProjectFilter("all");
        setProjectWikiActive(false);
        setProjectToolsActive(false);
        setProjectToolsLaunchRequest(null);
        setWikiRevealRequest(null);
      }
      await loadBundle();
      showDotWhisper(`已删除项目「${project.name}」，原有任务与工具已保留`);
    } catch (failure) {
      setError(errorText(failure));
      throw failure;
    }
  }, [loadBundle, showDotWhisper, taskProjectFilter]);

  const handleMoveMatterToProject = useCallback(async (matterId: string, projectId: string | null) => {
    const nextProjectId = normalizeTaskProjectId(projectId);
    const existingMatter = matters.find((m) => m.task.id === matterId);
    if (existingMatter && isSameTaskProject(existingMatter.task.projectId, nextProjectId)) {
      return;
    }
    try {
      await workspaceRpc<MatterSummary>("matter_set_project", {
        taskId: matterId,
        projectId: nextProjectId,
      });
      await loadBundle();
      if (xrayMatterId === matterId || sidebarTaskId === matterId || selectedTaskId === matterId) {
        await loadMatterXray(matterId);
      }
      const targetName = nextProjectId
        ? projects.find((p) => p.id === nextProjectId)?.name
        : undefined;
      showDotWhisper(targetName ? `已移入项目「${targetName}」` : "已移至「未分类」");
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadBundle, loadMatterXray, matters, projects, selectedTaskId, showDotWhisper, sidebarTaskId, xrayMatterId]);

  const taskProjectDrag = useTaskProjectDrag({
    enabled: section === "tasks" && activeProjects.length > 0,
    onDropTaskOnProject: (matterId, targetProjectId) => {
      void handleMoveMatterToProject(matterId, targetProjectId);
    },
  });

  const openNewTaskModal = (assigneeId?: string, initialText?: string, explicitProjectId?: string) => {
    if (taskModalCloseTimerRef.current !== null) {
      window.clearTimeout(taskModalCloseTimerRef.current);
      taskModalCloseTimerRef.current = null;
    }
    setTaskModalClosing(false);
    setTaskModalIntent("task");
    setTaskModalSourceContext("");
    if (typeof initialText === "string" && initialText.trim().length > 0) {
      setTaskDraft((current) => ({
        ...current,
        text: initialText,
        requestId: crypto.randomUUID(),
      }));
    }
    const inheritedProjectId = explicitProjectId !== undefined
      ? explicitProjectId
      : (section === "tasks" && taskProjectFilter !== "all" && taskProjectFilter !== "unassigned"
        && activeProjects.some((p) => p.id === taskProjectFilter))
        ? taskProjectFilter
        : (activeProjects.length > 0 ? "auto" : "");
    setTaskProjectId(inheritedProjectId);
    const inheritedProject = inheritedProjectId && inheritedProjectId !== "auto"
      ? activeProjects.find((p) => p.id === inheritedProjectId)
      : undefined;
    if (assigneeId) {
      setTaskAssigneeId(assigneeId);
    } else if (inheritedProject?.defaultAgentId && activeAgents.some((a) => a.id === inheritedProject.defaultAgentId)) {
      setTaskAssigneeId(inheritedProject.defaultAgentId);
    } else {
      setTaskAssigneeId("");
    }
    setSubmittingTask(false);
    setModal("task");
  };

  const openNewMicroToolTask = (seed?: {
    brief?: string;
    sourceContext?: string;
    authorAgentId?: string;
    projectId?: string;
  }) => {
    if (activeAgents.length === 0) {
      showDotWhisper("请先添加一位伙伴，才能帮你制作微工具");
      return;
    }
    if (taskModalCloseTimerRef.current !== null) {
      window.clearTimeout(taskModalCloseTimerRef.current);
      taskModalCloseTimerRef.current = null;
    }
    setTaskModalClosing(false);
    setTaskModalIntent("micro_tool");
    setTaskModalSourceContext(seed?.sourceContext?.trim() ?? "");
    const targetProjectId = seed?.projectId && activeProjects.some((p) => p.id === seed.projectId)
      ? seed.projectId
      : "";
    setTaskProjectId(targetProjectId);
    const targetProject = targetProjectId ? activeProjects.find((p) => p.id === targetProjectId) : undefined;
    setTaskDraft({
      ...emptyAgentDraft(),
      text: seed?.brief?.trim() ?? "",
      requestId: crypto.randomUUID(),
    });
    const preferredCoder = activeAgents.find((a) => /coder|dev|eng|开发|研发/i.test(`${a.slug} ${a.name}`));
    const projectAgent = targetProject?.defaultAgentId && activeAgents.some((a) => a.id === targetProject.defaultAgentId)
      ? targetProject.defaultAgentId
      : undefined;
    setTaskAssigneeId(seed?.authorAgentId || projectAgent || preferredCoder?.id || "");
    setSubmittingTask(false);
    setModal("task");
  };

  const openGeneralizeMicroToolTask = (tool: ToolRegistryRecord, sourceProject?: TaskProject) => {
    const projectLabel = sourceProject?.name ? `项目「${sourceProject.name}」` : "原项目";
    const brief = [
      `请帮我把${projectLabel}专属工具「${tool.title}」改造为可复用的通用工具：`,
      `1. 去掉里面只针对${projectLabel}写死的路径、名称或业务配置；`,
      `2. 如果它适合在任意项目里使用（比如分支管理、文档检查），改为「所有项目复用」，按当前项目自动切换目录并各自保存独立数据；如果与项目无关，则改为「日常通用」；`,
      `3. 改完后自动测试无误并原地更新。`,
    ].join("\n");
    const sourceContext = [
      `待改造工具：${tool.title} (${tool.id} / slug=${tool.slug})`,
      sourceProject ? `原所属项目：${sourceProject.name} (${sourceProject.id})` : "",
      sourceProject?.defaultCwd ? `原项目工作目录：${sourceProject.defaultCwd}` : "",
      `【改造技术要求】先用 keyline_list_tools 定位 ${tool.slug} 的 sourceDir；项目相关路径改为运行时读取 ctx.project（ctx.project?.defaultCwd / ctx.project?.name / ctx.exec(..., { cwd: "project" })）；测试通过后原地升级并通过 keyline_manage_tool(action: "set_scope", scopeMode: "project_bound" | "global") 切换作用域。`,
    ].filter(Boolean).join("\n");
    openNewMicroToolTask({
      brief,
      sourceContext,
      authorAgentId: tool.authorAgentId,
    });
  };

  const openNewScheduleModal = (agentId?: string, initialText = "", explicitProjectId?: string) => {
    setEditingScheduleId(null);
    setSchedTitle("");
    setSchedText(initialText);
    setSchedTiming(defaultScheduleDraftTiming());
    const inheritedProjectId = explicitProjectId !== undefined
      ? explicitProjectId
      : (section === "tasks" && taskProjectFilter !== "all" && taskProjectFilter !== "unassigned"
        && activeProjects.some((p) => p.id === taskProjectFilter))
        ? taskProjectFilter
        : "";
    setSchedProjectId(inheritedProjectId);
    const inheritedProject = inheritedProjectId ? activeProjects.find((p) => p.id === inheritedProjectId) : undefined;
    setSchedAgentId(agentId ?? inheritedProject?.defaultAgentId ?? secretaryAgent?.id ?? bundle?.agents?.[0]?.id ?? "");
    setSchedPlaybookId("");
    setSchedToolId("");
    setSchedToolInputJson("");
    setSchedNotifyBindingId("");
    setSchedNotifyChatId("");
    setSchedOnlyOnChange(false);
    setSchedShowMore(false);
    setModal("schedule");
  };

  const openScheduleFromPlaybook = (playbook: QuickAction, explicitProjectId?: string) => {
    setEditingScheduleId(null);
    setSchedPlaybookId("");
    setSchedTitle(playbook.title);
    setSchedText(playbook.promptTemplate ?? "");
    setSchedTiming(defaultScheduleDraftTiming());
    const inheritedProjectId = explicitProjectId !== undefined
      ? explicitProjectId
      : (playbook.projectId && activeProjects.some((p) => p.id === playbook.projectId))
        ? playbook.projectId
        : (section === "tasks" && taskProjectFilter !== "all" && taskProjectFilter !== "unassigned"
          && activeProjects.some((p) => p.id === taskProjectFilter))
          ? taskProjectFilter
          : "";
    setSchedProjectId(inheritedProjectId);
    const inheritedProject = inheritedProjectId ? activeProjects.find((p) => p.id === inheritedProjectId) : undefined;
    const validPlaybookAgentId = playbook.agentId && activeAgents.some((a) => a.id === playbook.agentId)
      ? playbook.agentId
      : undefined;
    setSchedAgentId(
      validPlaybookAgentId
      ?? inheritedProject?.defaultAgentId
      ?? secretaryAgent?.id
      ?? activeAgents[0]?.id
      ?? "",
    );
    setSchedToolId("");
    setSchedToolInputJson("");
    setSchedToolGateMode("always");
    setSchedNotifyBindingId("");
    setSchedNotifyChatId("");
    setSchedOnlyOnChange(false);
    setSchedShowMore(false);
    setModal("schedule");
  };

  const openEditScheduleModal = (schedule: TaskSchedule) => {
    setEditingScheduleId(schedule.id);
    setSchedTitle(schedule.title);
    setSchedText(schedule.text);
    setSchedTiming(scheduleToDraftTiming(schedule));
    setSchedProjectId(schedule.projectId ?? "");
    const validTarget = schedule.targetAgentId && agentsById.has(schedule.targetAgentId)
      ? schedule.targetAgentId
      : undefined;
    setSchedAgentId(validTarget ?? secretaryAgent?.id ?? bundle?.agents?.[0]?.id ?? "");
    setSchedPlaybookId(schedule.playbookId ?? "");
    setSchedToolId(schedule.toolId ?? "");
    setSchedToolInputJson(schedule.toolInputJson ?? "");
    setSchedToolGateMode(schedule.toolGateMode ?? "always");
    setSchedNotifyBindingId(schedule.notifyConnectorBindingId ?? "");
    setSchedNotifyChatId(schedule.notifyExternalChatId ?? "");
    setSchedOnlyOnChange(Boolean(schedule.onlyNotifyOnChange));
    setSchedShowMore(false);
    setModal("schedule");
  };

  const openNewWatcherModal = (explicitProjectId?: string) => {
    setEditingWatcherId(null);
    setWatchTitle("");
    setWatchFolderPath("");
    setWatchExtensionsText("");
    setWatchRecursive(false);
    setWatchGlobPattern("");
    setWatchPrompt("");
    setWatchPlaybookId("");
    setWatchToolId("");
    setWatchToolGateMode("always");
    const inheritedProjectId = explicitProjectId !== undefined
      ? explicitProjectId
      : (section === "tasks" && taskProjectFilter !== "all" && taskProjectFilter !== "unassigned"
        && activeProjects.some((p) => p.id === taskProjectFilter))
        ? taskProjectFilter
        : "";
    setWatchProjectId(inheritedProjectId);
    const inheritedProject = inheritedProjectId ? activeProjects.find((p) => p.id === inheritedProjectId) : undefined;
    setWatchAgentId(inheritedProject?.defaultAgentId ?? secretaryAgent?.id ?? bundle?.agents?.[0]?.id ?? "");
    setWatchNotifyBindingId("");
    setWatchNotifyChatId("");
    setWatchShowMore(false);
    setModal("watcher");
  };

  const openEditWatcherModal = (watcher: FolderWatcher) => {
    setEditingWatcherId(watcher.id);
    setWatchTitle(watcher.title);
    setWatchFolderPath(watcher.folderPath);
    setWatchExtensionsText(watcher.extensions.join(", "));
    setWatchRecursive(Boolean(watcher.recursive));
    setWatchGlobPattern(watcher.globPattern ?? "");
    setWatchPrompt(watcher.promptTemplate);
    setWatchPlaybookId(watcher.playbookId ?? "");
    setWatchToolId(watcher.toolId ?? "");
    setWatchToolGateMode(watcher.toolGateMode ?? "always");
    setWatchProjectId(watcher.projectId ?? "");
    const validTarget = watcher.targetAgentId && agentsById.has(watcher.targetAgentId)
      ? watcher.targetAgentId
      : undefined;
    setWatchAgentId(validTarget ?? secretaryAgent?.id ?? bundle?.agents?.[0]?.id ?? "");
    setWatchNotifyBindingId(watcher.notifyConnectorBindingId ?? "");
    setWatchNotifyChatId(watcher.notifyExternalChatId ?? "");
    setWatchShowMore(false);
    setModal("watcher");
  };

  const openFineTuneAutomationDraft = (draft: AutomationDraft) => {
    const validProjectId = draft.projectId && projects.some((p) => p.id === draft.projectId)
      ? draft.projectId
      : "";
    const validAgentId = draft.targetAgentId && agentsById.has(draft.targetAgentId)
      ? draft.targetAgentId
      : (secretaryAgent?.id ?? bundle?.agents?.[0]?.id ?? "");

    if (draft.kind === "schedule" && draft.schedule) {
      const s = draft.schedule;
      const anchor = new Date(s.startsAt || Date.now() + 3_600_000);
      const pad2 = (n: number) => String(Math.max(0, Math.floor(n))).padStart(2, "0");
      setEditingScheduleId(null);
      setSchedTitle(draft.title);
      setSchedText(s.text);
      setSchedTiming({
        cadence: s.cadence,
        timeOfDay: `${pad2(s.hour)}:${pad2(s.minute)}`,
        dateStr: formatLocalDateInput(anchor),
        weekday: s.weekdays?.[0] ?? anchor.getDay(),
      });
      setSchedProjectId(validProjectId);
      setSchedAgentId(validAgentId);
      setSchedPlaybookId(draft.playbookId ?? "");
      setSchedToolId("");
      setSchedToolInputJson("");
      setSchedNotifyBindingId(draft.notifyConnectorBindingId ?? "");
      setSchedNotifyChatId(draft.notifyExternalChatId ?? "");
      setSchedOnlyOnChange(Boolean(s.onlyNotifyOnChange));
      setSchedShowMore(false);
      setModal("schedule");
      return;
    }

    if (draft.kind === "watcher" && draft.watcher) {
      const w = draft.watcher;
      setEditingWatcherId(null);
      setWatchTitle(draft.title);
      setWatchFolderPath(w.folderPath);
      setWatchExtensionsText(w.extensions.join(", "));
      setWatchRecursive(Boolean(w.recursive));
      setWatchGlobPattern(w.globPattern ?? "");
      setWatchPrompt(w.promptTemplate);
      setWatchPlaybookId(draft.playbookId ?? "");
      setWatchToolId("");
      setWatchProjectId(validProjectId);
      setWatchAgentId(validAgentId);
      setWatchNotifyBindingId(draft.notifyConnectorBindingId ?? "");
      setWatchNotifyChatId(draft.notifyExternalChatId ?? "");
      setWatchShowMore(false);
      setModal("watcher");
    }
  };

  const pickWatcherDirectory = async () => {
    if (pickingWatchDir) return;
    setPickingWatchDir(true);
    try {
      const picked = await invoke<string | null>("agent_pick_directory", {
        title: "选择要自动监听的本地文件夹",
      });
      if (picked && picked.trim()) {
        setWatchFolderPath(picked.trim());
        if (!watchTitle.trim()) {
          const base = picked.trim().split(/[\\/]/).filter(Boolean).pop();
          if (base) setWatchTitle(`监听 ${base}`);
        }
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPickingWatchDir(false);
    }
  };

  const handleScanWatcherNow = async (watcherId: string) => {
    try {
      const res = await workspaceRpc<{ triggered: number }>("watcher_scan_now", { watcherId });
      await loadBundle();
      showDotWhisper(res?.triggered ? `发现 ${res.triggered} 个新文件并已派发处理` : "当前目录没有待处理的新文件");
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleRunScheduleNow = async (scheduleId: string) => {
    try {
      const created = await workspaceRpc<BackgroundTask>("schedule_run_now", { scheduleId });
      await loadBundle();
      if (created?.id) {
        openMatterXray(created.id);
      }
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const handleArchiveAgent = async (agentId: string) => {
    try {
      await workspaceRpc("agent_archive", { id: agentId, archived: true });
      const next = await loadBundle();
      if (next && currentChannel?.primaryAgentId === agentId) {
        const fallbackCh = resolveActiveDirectChannel(next.channels, "", next.agents);
        if (fallbackCh) {
          setChannelId(fallbackCh.id);
        } else {
          const nextActiveAgent = next.agents.find((a) => !a.archived);
          if (nextActiveAgent) {
            await ensureDirectChannel(nextActiveAgent);
          }
        }
      }
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  // --- Form Submissions ---

  const handleSavePartner = async ({ existing, draft }: PartnerSavePayload): Promise<AgentProfile | undefined> => {
    try {
      const saved = await workspaceRpc<AgentProfile>("agent_upsert", {
        ...(existing ? { id: existing.id, slug: existing.slug } : {}),
        ...(activeOrgId && !existing ? { orgId: activeOrgId } : {}),
        name: draft.name,
        roleTitle: draft.roleTitle,
        ...(existing?.reportsToAgentId ? { reportsToAgentId: existing.reportsToAgentId } : {}),
        description: draft.description,
        runtimeProviderId: draft.runtimeProviderId,
        ...(draft.fallbackRuntimeProviderIds ? { fallbackRuntimeProviderIds: draft.fallbackRuntimeProviderIds } : {}),
        ...(draft.runtimeOverride ? { runtimeOverride: draft.runtimeOverride } : {}),
        defaultCwd: draft.defaultCwd,
        workspacePolicy: draft.workspacePolicy,
        ...(draft.executionSafetyMode ? { executionSafetyMode: draft.executionSafetyMode } : {}),
        ...(draft.monthlyBudgetUsd !== undefined ? { monthlyBudgetUsd: draft.monthlyBudgetUsd } : {}),
        memoryMode: draft.memoryMode,
        systemPrompt: draft.systemPrompt,
        contextRules: draft.contextRules,
        skillIds: draft.skillIds,
        extensionIds: draft.extensionIds,
        mcpPolicy: {
          ...(existing?.mcpPolicy ?? {
            artifacts: true,
            memoryRead: true,
            memoryWrite: true,
          }),
          ...draft.mcpPolicy,
        },
        avatar: {
          icon: existing?.avatar?.icon ?? "sparkles",
          ...(draft.avatarMofli?.skin?.colors?.body
            ? { color: draft.avatarMofli.skin.colors.body }
            : existing?.avatar?.color
              ? { color: existing.avatar.color }
              : {}),
          ...(draft.avatarMofli !== undefined ? { mofli: draft.avatarMofli } : {}),
        },
        ...(existing ? {
          maxConcurrency: existing.maxConcurrency,
        } : {}),
      });
      await loadBundle();
      return saved;
    } catch (failure) {
      setError(errorText(failure));
      return undefined;
    }
  };

  const submitTaskDraft = async (submission: AgentDraft) => {
    if (submittingTask) return;

    let activeCommand = submission.command ?? null;
    let activeSkills = [...(submission.skills ?? [])];
    let bodyText = submission.text;

    if (!activeCommand && bodyText.trim().startsWith("/")) {
      const parsed = parseLeadingSlashInput(bodyText, taskComposerSkills, taskSlashCommands);
      if (parsed?.kind === "builtin") {
        if (!parsed.body && submission.attachments.length === 0) {
          setTaskDraft((current) => ({
            ...current,
            text: "",
            command: {
              id: parsed.command.id,
              label: parsed.command.label,
              title: parsed.command.title,
              placeholderHint: parsed.command.placeholderHint,
              allowEmptyBody: parsed.command.allowEmptyBody,
            },
            requestId: crypto.randomUUID(),
          }));
          return;
        }
        activeCommand = {
          id: parsed.command.id,
          label: parsed.command.label,
          title: parsed.command.title,
          placeholderHint: parsed.command.placeholderHint,
          allowEmptyBody: parsed.command.allowEmptyBody,
        };
        bodyText = parsed.body;
      } else if (parsed?.kind === "skill") {
        if (!activeSkills.some((s) => s.id === parsed.skill.id)) {
          activeSkills.push({
            id: parsed.skill.id,
            name: parsed.skill.name,
            description: parsed.skill.description,
          });
        }
        if (!parsed.body && submission.attachments.length === 0) {
          setTaskDraft((current) => ({
            ...current,
            text: "",
            skills: activeSkills,
            requestId: crypto.randomUUID(),
          }));
          return;
        }
        bodyText = parsed.body;
      }
    }

    const composedText = composeComposerPrompt({
      text: bodyText,
      command: activeCommand,
      skills: activeSkills,
      contextRefs: submission.contextRefs,
    });
    if (!composedText && submission.attachments.length === 0) return;

    const titleSource = bodyText.trim()
      || submission.attachments[0]?.name
      || submission.contextRefs?.[0]?.label
      || activeSkills[0]?.name
      || "新任务";

    const isMicroToolTask = taskModalIntent === "micro_tool";
    const isProjectBoundMicroTool = isMicroToolTask && taskProjectId === "__project_bound__";
    const resolvedMicroToolProject = isMicroToolTask && taskProjectId && taskProjectId !== "auto" && !isProjectBoundMicroTool
      ? activeProjects.find((p) => p.id === taskProjectId)
      : undefined;
    const finalTitle = isMicroToolTask
      ? `制作微工具：${deriveTaskTitleFromText(titleSource)}`
      : deriveTaskTitleFromText(titleSource);
    const finalText = isMicroToolTask
      ? [
          isProjectBoundMicroTool
            ? "请严格遵循内置技能 `keyline-micro-tools`（含其 `references/` 规范），帮我制作一个「所有项目复用」的 Keyline 本地微工具（传参 `scopeMode: \"project_bound\"`，不绑定单个 `projectId`）：运行时通过 `ctx.project?.defaultCwd`、`ctx.project?.name` 和 `ctx.exec(..., { cwd: \"project\" })` 自动适配当前项目目录，持久化数据由 Keyline 按项目自动隔离。"
            : resolvedMicroToolProject
              ? `请严格遵循内置技能 \`keyline-micro-tools\`（含其 \`references/\` 规范），帮我为项目「${resolvedMicroToolProject.name}」制作一个项目专属的 Keyline 本地微工具，并通过传参 \`scopeMode: "project"\` 与 \`projectId: "${resolvedMicroToolProject.id}"\` 直接上架到该项目的「工具箱」（不要写死项目本地路径，优先使用 \`ctx.project?.defaultCwd\` 与 \`ctx.exec(..., { cwd: "project" })\`）。`
              : "请严格遵循内置技能 `keyline-micro-tools`（含其 `references/` 规范），帮我制作一个日常通用的 Keyline 本地微工具（`scopeMode: \"global\"`）并直接上架到「工具」工作台。",
          "",
          `【工具需求】\n${composedText}`,
          ...(taskModalSourceContext ? ["", `【参考上下文】\n${taskModalSourceContext}`] : []),
        ].join("\n")
      : composedText;

    setSubmittingTask(true);
    try {
      const attachments = await encodeDraftAttachments(submission.attachments);
      const matterProjectId = isProjectBoundMicroTool ? "" : taskProjectId;
      const created = await workspaceRpc<MatterSummary>("matter_create", {
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        ...(matterProjectId ? { projectId: matterProjectId } : {}),
        requestId: submission.requestId || crypto.randomUUID(),
        title: finalTitle,
        text: finalText,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(currentChannel?.id ? { channelId: currentChannel.id } : {}),
        ...(selectedTaskAssignee?.id ? { ownerAgentId: selectedTaskAssignee.id } : {}),
        ...(newTaskSafetyOverride ? { executionSafetyMode: newTaskSafetyOverride } : {}),
      });
      if (taskModalCloseTimerRef.current !== null) {
        window.clearTimeout(taskModalCloseTimerRef.current);
        taskModalCloseTimerRef.current = null;
      }
      setTaskModalClosing(false);
      setTaskModalIntent("task");
      setTaskModalSourceContext("");
      setTaskDraft(emptyAgentDraft());
      setTaskAssigneeId("");
      setTaskProjectId("");
      setNewTaskSafetyOverride(null);
      setModal(null);
      setProjectWikiActive(false);
      setProjectToolsActive(false);
      setSelectedTaskId(created.task.id);
      setXrayMatterId(created.task.id);
      setSection("tasks");
      await loadBundle();
      await loadMatterXray(created.task.id);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSubmittingTask(false);
    }
  };

  const submitScheduleForm = async (event?: FormEvent) => {
    event?.preventDefault();
    const linkedToolTitle = schedToolId
      ? (bundle?.tools ?? []).find((t) => t.id === schedToolId)?.title
      : undefined;
    const effectiveTitle = deriveScheduleTitle(schedTitle, schedText, linkedToolTitle);
    if (!effectiveTitle || (!schedText.trim() && !schedToolId) || submittingSchedule) return;
    setSubmittingSchedule(true);
    try {
      const startsAt = computeStartsAtFromDraft(schedTiming);
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
      const payload = {
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        projectId: schedProjectId || null,
        title: effectiveTitle,
        text: schedText.trim(),
        startsAt,
        timeZone,
        cadence: schedTiming.cadence,
        targetAgentId: schedAgentId,
        channelId: currentChannel?.id ?? DEFAULT_CHANNEL,
        playbookId: schedPlaybookId || undefined,
        toolId: schedToolId || undefined,
        toolInputJson: schedToolId && schedToolInputJson.trim() ? schedToolInputJson.trim() : undefined,
        toolGateMode: schedToolId ? schedToolGateMode : "always",
        notifyConnectorBindingId: schedNotifyBindingId || undefined,
        notifyExternalChatId: schedNotifyBindingId && schedNotifyChatId.trim() ? schedNotifyChatId.trim() : undefined,
        onlyNotifyOnChange: schedOnlyOnChange,
      };
      if (editingScheduleId) {
        await workspaceRpc("schedule_update", {
          scheduleId: editingScheduleId,
          ...payload,
        });
      } else {
        await workspaceRpc("schedule_create", {
          requestId: crypto.randomUUID(),
          ...payload,
        });
      }
      setEditingScheduleId(null);
      setModal(null);
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSubmittingSchedule(false);
    }
  };

  const submitWatcherForm = async (event?: FormEvent) => {
    event?.preventDefault();
    const effectiveTitle = deriveWatcherTitle(watchTitle, watchFolderPath);
    if (!effectiveTitle || !watchFolderPath.trim() || submittingWatcher) return;
    setSubmittingWatcher(true);
    try {
      const extensions = watchExtensionsText
        .split(/[,，\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
        .map((s) => (s.startsWith(".") ? s : `.${s}`));
      const payload = {
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        projectId: watchProjectId || null,
        title: effectiveTitle,
        folderPath: watchFolderPath.trim(),
        extensions,
        recursive: watchRecursive,
        globPattern: watchGlobPattern.trim() || undefined,
        promptTemplate: watchPrompt.trim(),
        playbookId: watchPlaybookId || undefined,
        toolId: watchToolId || undefined,
        toolGateMode: watchToolId ? watchToolGateMode : "always",
        targetAgentId: watchAgentId || undefined,
        channelId: currentChannel?.id ?? DEFAULT_CHANNEL,
        notifyConnectorBindingId: watchNotifyBindingId || undefined,
        notifyExternalChatId: watchNotifyBindingId && watchNotifyChatId.trim() ? watchNotifyChatId.trim() : undefined,
      };
      if (editingWatcherId) {
        await workspaceRpc("watcher_update", { watcherId: editingWatcherId, ...payload });
      } else {
        await workspaceRpc("watcher_create", payload);
      }
      setEditingWatcherId(null);
      setModal(null);
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSubmittingWatcher(false);
    }
  };

  useEffect(() => {
    if (modal !== "github_watcher" || !ghWatchEndpointId) {
      setGhReposOptions([]);
      return;
    }
    let cancelled = false;
    setLoadingGhRepos(true);
    void workspaceRpc<{ repos?: Array<{ fullName: string; private: boolean; description?: string }> }>("github_repos_list", {
      endpointId: ghWatchEndpointId,
      perPage: 100,
    })
      .then((res) => {
        if (!cancelled) setGhReposOptions(Array.isArray(res?.repos) ? res.repos : []);
      })
      .catch(() => {
        if (!cancelled) setGhReposOptions([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingGhRepos(false);
      });
    return () => { cancelled = true; };
  }, [modal, ghWatchEndpointId]);

  const openNewGitHubWatcherModal = (projectId?: string) => {
    const ghEndpoints = (bundle?.endpoints ?? []).filter((ep) => ep.platform === "github" && ep.enabled);
    const firstEp = ghEndpoints[0] ?? (bundle?.endpoints ?? []).find((ep) => ep.platform === "github");
    const targetProject = projectId ? projects.find((p) => p.id === projectId) : undefined;
    // If project contextUrls has a github.com/owner/repo entry, prefill it automatically!
    const projectGhUrl = (targetProject?.contextUrls ?? []).find((u) => /github\.com\/[^/]+\/[^/]+/i.test(u));
    const prefilledRepo = projectGhUrl
      ? (projectGhUrl.match(/github\.com\/([^/\s#?]+\/[^/\s#?]+)/i)?.[1]?.replace(/\.git$/i, "") ?? "")
      : "";
    setEditingGhWatcherId(null);
    setGhWatchTitle("");
    setGhWatchEndpointId(firstEp?.id ?? "");
    setGhWatchRepo(prefilledRepo);
    setGhWatchEvents(["issues_opened", "issue_comments"]);
    setGhWatchLabels("");
    setGhWatchReplyMode("require_approval");
    setGhWatchPollSec(120);
    setGhWatchPrompt("");
    setGhWatchAgentId(targetProject?.defaultAgentId ?? activeAgents[0]?.id ?? "");
    setGhWatchProjectId(projectId ?? "");
    setGhWatchNotifyRef("");
    setGhWatchIgnoreSelf(false);
    setGhWatchAdvancedOpen(false);
    setModal("github_watcher");
  };

  const openEditGitHubWatcherModal = (gw: GitHubWatcher) => {
    setEditingGhWatcherId(gw.id);
    setGhWatchTitle(gw.title);
    setGhWatchEndpointId(gw.endpointId);
    setGhWatchRepo(gw.repo);
    setGhWatchEvents(gw.events.length ? [...gw.events] : ["issues_opened", "issue_comments"]);
    setGhWatchLabels(gw.labelFilter.join(", "));
    setGhWatchReplyMode(gw.replyMode);
    setGhWatchPollSec(gw.pollIntervalSec || 120);
    setGhWatchPrompt(gw.promptTemplate || "");
    setGhWatchAgentId(gw.targetAgentId ?? "");
    setGhWatchProjectId(gw.projectId ?? "");
    setGhWatchNotifyRef(gw.notifyConnectorBindingId ?? "");
    setGhWatchIgnoreSelf(Boolean(gw.ignoreSelf));
    setGhWatchAdvancedOpen(Boolean(gw.labelFilter.length || gw.promptTemplate || gw.notifyConnectorBindingId || gw.ignoreSelf || gw.pollIntervalSec !== 120));
    setModal("github_watcher");
  };

  const handlePollGitHubWatcherNow = async (watcherId: string) => {
    try {
      await workspaceRpc("github_watcher_poll_now", { watcherId });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  };

  const submitGitHubWatcherForm = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!ghWatchEndpointId || !ghWatchRepo.trim() || submittingGhWatcher) return;
    setSubmittingGhWatcher(true);
    try {
      const repoClean = ghWatchRepo.trim();
      const titleClean = ghWatchTitle.trim() || `监听 ${repoClean}`;
      const labelFilter = ghWatchLabels.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean);
      const payload = {
        ...(activeOrgId ? { orgId: activeOrgId } : {}),
        projectId: ghWatchProjectId || null,
        title: titleClean,
        endpointId: ghWatchEndpointId,
        repo: repoClean,
        events: ghWatchEvents.length ? ghWatchEvents : ["issues_opened", "issue_comments"],
        labelFilter,
        ignoreSelf: ghWatchIgnoreSelf,
        pollIntervalSec: Math.max(30, Math.min(3600, Number(ghWatchPollSec) || 120)),
        replyMode: ghWatchReplyMode,
        promptTemplate: ghWatchPrompt.trim(),
        targetAgentId: ghWatchAgentId || undefined,
        channelId: currentChannel?.id ?? DEFAULT_CHANNEL,
        notifyConnectorBindingId: ghWatchNotifyRef || undefined,
      };
      if (editingGhWatcherId) {
        await workspaceRpc("github_watcher_update", { watcherId: editingGhWatcherId, ...payload });
      } else {
        await workspaceRpc("github_watcher_create", payload);
      }
      setEditingGhWatcherId(null);
      setModal(null);
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSubmittingGhWatcher(false);
    }
  };

  const normalizedQuery = convQuery.trim().toLowerCase();
  const topicChannels = useMemo(
    () => selectTopicChannels(bundle?.channels ?? [], agentsById, convQuery),
    [bundle?.channels, agentsById, convQuery],
  );
  const externalChannels = useMemo(
    () => selectExternalChannels(bundle?.channels ?? [], agentsById, convQuery),
    [bundle?.channels, agentsById, convQuery],
  );
  const externalChannelLinksById = useMemo(
    () => new Map((bundle?.externalChannelLinks ?? []).map((link) => [link.channelId, link])),
    [bundle?.externalChannelLinks],
  );
  const externalChannelsByAgentId = useMemo(() => {
    const grouped = new Map<string, Channel[]>();
    for (const ch of externalChannels) {
      if (!ch.primaryAgentId) continue;
      const list = grouped.get(ch.primaryAgentId) ?? [];
      list.push(ch);
      grouped.set(ch.primaryAgentId, list);
    }
    return grouped;
  }, [externalChannels]);
  const currentExternalLink = currentChannel ? externalChannelLinksById.get(currentChannel.id) : undefined;
  const currentExternalHeaderBadge = useMemo(
    () => (currentChannel && isExternalChannel(currentChannel)
      ? formatExternalChannelBadge(currentChannel, currentExternalLink)
      : null),
    [currentChannel, currentExternalLink],
  );
  const canManualSendToExternal = Boolean(
    currentExternalLink
    && currentExternalHeaderBadge
    && (currentExternalLink.platform === "feishu"
      || currentExternalLink.platform === "dingtalk"
      || currentExternalLink.platform === "wechat"
      || currentExternalLink.platform === "wecom"),
  );
  const currentExternalBotLabel = useMemo(() => {
    if (!currentExternalLink) return "";
    const matched = (bundle?.connectors ?? []).find((c) => c.endpoint.id === currentExternalLink.endpointId);
    return matched?.endpoint.externalActorName?.trim()
      || matched?.endpoint.label?.trim()
      || primaryAgent?.name
      || "机器人";
  }, [bundle?.connectors, currentExternalLink, primaryAgent?.name]);

  const handleConfirmExternalSend = useCallback(async () => {
    if (!pendingExternalSend || sendingExternalMessage) return;
    const trimmed = pendingExternalSend.text.trim();
    if (!trimmed) {
      setExternalSendError("发送内容不能为空。");
      return;
    }
    setSendingExternalMessage(true);
    setExternalSendError("");
    try {
      await workspaceRpc("connector_send_to_channel", {
        channelId: pendingExternalSend.channelId,
        text: trimmed,
      });
      const sentId = pendingExternalSend.messageId;
      setSentExternalMsgIds((prev) => ({ ...prev, [sentId]: true }));
      setPendingExternalSend(null);
    } catch (failure) {
      setExternalSendError(errorText(failure));
    } finally {
      setSendingExternalMessage(false);
    }
  }, [pendingExternalSend, sendingExternalMessage]);
  const localTopicChannels = topicChannels;

  const directChatAgents = useMemo(() => {
    const list = (bundle?.agents ?? []).filter((a) => !a.archived);
    if (!normalizedQuery) return list;
    return list.filter((a) => (
      matchAgentMentionQuery(a, normalizedQuery) < Infinity
      || (externalChannelsByAgentId.get(a.id)?.length ?? 0) > 0
    ));
  }, [bundle?.agents, normalizedQuery, externalChannelsByAgentId]);

  const directChatAgentIds = useMemo(
    () => directChatAgents.map((a) => a.id),
    [directChatAgents],
  );
  const canReorderPartners = !normalizedQuery && directChatAgents.length > 1;

  const handleReorderPartners = useCallback((nextIds: string[]) => {
    const seq = ++partnerReorderSeqRef.current;
    bundleSyncEpochRef.current += 1;
    setBundle((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        agents: applyAgentOrder(prev.agents, nextIds),
      };
    });
    void workspaceRpc<AgentProfile[]>("agents_reorder", {
      agentIds: nextIds,
      ...(activeOrgId ? { orgId: activeOrgId } : {}),
    })
      .then((reordered) => {
        if (seq !== partnerReorderSeqRef.current) return;
        setBundle((prev) => {
          if (!prev) return prev;
          const archived = prev.agents.filter((a) => a.archived);
          return {
            ...prev,
            agents: [...reordered, ...archived],
          };
        });
      })
      .catch((failure) => {
        if (seq !== partnerReorderSeqRef.current) return;
        setError(errorText(failure));
        void loadBundle();
      });
  }, [activeOrgId, loadBundle]);

  const partnerDrag = usePartnerListDragReorder({
    orderedIds: directChatAgentIds,
    enabled: canReorderPartners,
    onReorder: handleReorderPartners,
  });

  const unassignedExternalChannels = useMemo(() => {
    const visibleAgentIds = new Set(directChatAgents.map((a) => a.id));
    return externalChannels.filter((ch) => !ch.primaryAgentId || !visibleAgentIds.has(ch.primaryAgentId));
  }, [externalChannels, directChatAgents]);

  const allExternalChannels = useMemo(
    () => selectExternalChannels(bundle?.channels ?? [], agentsById, ""),
    [bundle?.channels, agentsById],
  );
  const activePartnerExternalChannels = useMemo(
    () => (primaryAgent ? allExternalChannels.filter((ch) => ch.primaryAgentId === primaryAgent.id) : []),
    [primaryAgent, allExternalChannels],
  );

  useEffect(() => {
    setExtSwitcherOpen(false);
  }, [primaryAgent?.id, section]);

  useEffect(() => {
    if (!extSwitcherOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (extSwitcherRef.current && !extSwitcherRef.current.contains(e.target as Node)) {
        setExtSwitcherOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExtSwitcherOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [extSwitcherOpen]);

  const pendingApprovals = bundle?.approvals ?? [];
  const pendingCount = pendingApprovals.length;
  const seenNotifiedApprovalIdsRef = useRef<Set<string>>(new Set());
  const approvalsHydratedRef = useRef(false);

  const currentChannelApprovals = useMemo(
    () => selectChannelPendingApprovals(pendingApprovals, currentChannel?.id),
    [pendingApprovals, currentChannel?.id],
  );
  const pendingChatApprovalsByChannel = useMemo(
    () => countPendingChatApprovalsByChannel(pendingApprovals),
    [pendingApprovals],
  );

  // Send native macOS notifications on newly arrived approvals without blocking workspace UI.
  useEffect(() => {
    const seen = seenNotifiedApprovalIdsRef.current;
    if (approvalsHydratedRef.current) {
      for (const ap of pendingApprovals) {
        if (seen.has(ap.id)) continue;
        const agent = agentsById.get(ap.agentId);
        const engineLabel = typeof ap.detail?.engine === "string" && ap.detail.engine.trim()
          ? ap.detail.engine.trim()
          : (typeof ap.detail?.runtimeName === "string" ? ap.detail.runtimeName : "");
        void invoke("desktop_notify", {
          id: `live-approval:${ap.id}`,
          title: "需要审批确认",
          subtitle: [agent?.name, engineLabel].filter(Boolean).join(" · ") || "伙伴执行审批",
          body: ap.title,
          target: { section: "inbox" },
        }).catch(() => {});
      }
    }
    for (const ap of pendingApprovals) {
      seen.add(ap.id);
    }
    if (bundle) {
      approvalsHydratedRef.current = true;
    }
  }, [agentsById, bundle, pendingApprovals]);
  const inboxItems = bundle?.inbox ?? [];
  const tasksNavBadge = useMemo(
    () => computeTasksNavBadgeSummary(matters, inboxItems),
    [matters, inboxItems],
  );
  const inboxPendingCount = tasksNavBadge.total;
  const inboxUrgentCount = useMemo(
    () => inboxItems.filter((item) => item.kind === "decision" || item.kind === "plan_review").length,
    [inboxItems],
  );
  const channelDocs = bundle?.documents ?? [];
  const channelSharedArtifacts = useMemo<SharedArtifactItem[]>(() => {
    const seen = new Map<string, SharedArtifactItem>();
    const messages = bundle?.snapshot.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]!;
      const isUser = msg.role === "user";
      const senderAgent = !isUser && msg.senderAgentId ? agentsById.get(msg.senderAgentId) : undefined;
      const senderName = isUser ? "我" : (senderAgent?.name ?? primaryAgent?.name);
      for (const art of msg.attachments ?? []) {
        if (!seen.has(art.id)) {
          seen.set(art.id, {
            artifact: art,
            origin: isUser ? "user" : "agent",
            senderName,
            timestamp: art.createdAt || msg.createdAt,
          });
        }
      }
    }
    const runs = bundle?.snapshot.runs ?? [];
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      const run = runs[i]!;
      const runAgent = run.agentId ? agentsById.get(run.agentId) : undefined;
      for (const art of run.artifacts ?? []) {
        if (!seen.has(art.id)) {
          seen.set(art.id, {
            artifact: art,
            origin: "agent",
            senderName: runAgent?.name ?? primaryAgent?.name,
            timestamp: art.createdAt || run.updatedAt || run.createdAt,
          });
        }
      }
    }
    return [...seen.values()].sort(
      (a, b) => (b.timestamp ?? b.artifact.createdAt) - (a.timestamp ?? a.artifact.createdAt),
    );
  }, [bundle?.snapshot.messages, bundle?.snapshot.runs, agentsById, primaryAgent?.name]);
  const channelArtifacts = useMemo(
    () => channelSharedArtifacts.map((item) => item.artifact),
    [channelSharedArtifacts],
  );
  const workspaceRefreshToken = useMemo(() => {
    const runs = bundle?.snapshot.runs ?? [];
    const lastRun = runs[runs.length - 1];
    const settledAt = lastRun?.status === "running" ? 0 : (lastRun?.updatedAt ?? 0);
    return `${channelId}:${runs.length}:${lastRun?.status ?? ""}:${settledAt}:${channelDocs.length}`;
  }, [channelId, bundle?.snapshot.runs, channelDocs.length]);
  const browserOccluded = commandPaletteOpen
    || guideModalTab !== null
    || orgSwitcherOpen
    || Boolean(modal)
    || runtimeInstallModalOpen
    || Boolean(pendingDeleteMatter)
    || Boolean(pendingExternalSend)
    || Boolean(playbookEditorDraft)
    || Boolean(activeMicroToolId)
    || Boolean(chatPreviewArtifact)
    || Boolean(chatPreviewToolImage)
    || Boolean(editingOrg)
    || Boolean(projectModal)
    || Boolean(waitModalMatter);

  const partnerSidebarOpen = section === "chat" && partnerConfigMode === null && docSidebarOpen;

  const partnerFilesExtension = useConversationFilesExtension({
    scope: "agent",
    agentId: primaryAgent?.id,
    artifacts: channelArtifacts,
    sharedArtifacts: channelSharedArtifacts,
    documents: channelDocs,
    activeDocId,
    docOpenSeq: sidebarDocOpenSeq,
    agentsById,
    defaultChannelId: currentChannel?.id ?? DEFAULT_SECRETARY_CHANNEL_ID,
    refreshToken: workspaceRefreshToken,
    open: partnerSidebarOpen,
    active: partnerSidebarOpen && workspaceSidebarTab === "files",
    fullscreen: workspaceSidebarFullscreen,
    showDocs: true,
    onSelectDoc: setActiveDocId,
    onDocumentChanged: async (saved) => {
      setActiveDocId(saved.id);
      await loadBundle();
    },
    onRefreshShared: () => {
      void loadBundle();
    },
    onOpenLink: openExternalLink,
  });

  const partnerTasksExtension = usePartnerTasksExtension({
    agentId: primaryAgent?.id,
    matters,
    agentsById,
    activeTaskId: sidebarTaskId,
    taskOpenSeq: sidebarTaskOpenSeq,
    fullscreen: workspaceSidebarFullscreen,
    active: partnerSidebarOpen && workspaceSidebarTab === "tasks",
    onSelectTask: (nextTaskId) => {
      setSidebarTaskId(nextTaskId);
    },
    onOpenTaskInWorkbench: (taskId) => {
      setWorkspaceSidebarFullscreen(false);
      openMatterXray(taskId);
    },
    onRefreshTasks: () => {
      void loadBundle();
    },
    onCreateTask: (assigneeId) => openNewTaskModal(assigneeId),
    onDeleteTask: (matter) => setPendingDeleteMatter(matter),
  });

  const partnerMemoryExtension = usePartnerMemoryExtension({
    agent: primaryAgent,
  });

  const partnerBrowserExt = useConversationBrowserExtension({
    scope: {
      kind: "agent",
      channelId: currentChannel?.id ?? DEFAULT_SECRETARY_CHANNEL_ID,
      ...(primaryAgent?.id ? { agentId: primaryAgent.id } : {}),
    },
    snapshot: browserSnapshot,
    onSnapshotChange: setBrowserSnapshot,
    preferredTabId: preferredBrowserTabId,
    occluded: browserOccluded,
    onOpenSettings: openBrowserSettings,
  });

  const openProjectNav = useCallback((
    projectId: string,
    opts?: { openWiki?: boolean; openTools?: boolean; toolId?: string; toolsTab?: "shortcuts"; openMoveModal?: boolean; wikiPath?: string; wikiRootKey?: string },
  ) => {
    setPartnerConfigMode(null);
    setTaskProjectFilter(projectId);
    setTaskWorkbenchView("my_turn");
    setProjectWikiActive(Boolean(opts?.openWiki));
    setProjectToolsActive(Boolean(opts?.openTools));
    if (opts?.openTools && (opts?.toolsTab === "shortcuts" || opts?.toolId || opts?.openMoveModal)) {
      setProjectToolsLaunchRequest({
        ...(opts.toolsTab === "shortcuts" ? { tab: "shortcuts" } : {}),
        ...(opts.toolId ? { toolId: opts.toolId } : {}),
        ...(opts.openMoveModal ? { openMoveModal: true } : {}),
        nonce: Date.now(),
      });
    }
    if (opts?.wikiPath) {
      setWikiRevealRequest({
        projectId,
        rootKey: opts.wikiRootKey ?? "wiki",
        relativePath: opts.wikiPath,
        nonce: Date.now(),
      });
    }
    const currentMatter = (xrayMatterId ?? selectedTaskId)
      ? matters.find((m) => m.task.id === (xrayMatterId ?? selectedTaskId))
      : undefined;
    if (currentMatter && currentMatter.task.projectId !== projectId) {
      setXrayMatterId(null);
      setSelectedTaskId(null);
    }
    setTasksRailRevealSeq((n) => n + 1);
    setSection("tasks");
  }, [matters, selectedTaskId, setSection, xrayMatterId]);

  const openGlobalToolsPage = useCallback((toolId: string) => {
    setPartnerConfigMode(null);
    setSection("tools");
    setToolsLaunchRequest({ toolId, nonce: Date.now() });
  }, [setSection]);

  const partnerToolsExt = useConversationToolsExtension({
    project: null,
    projects,
    tools: bundle?.tools ?? [],
    selectedToolId: partnerSidebarToolId,
    reloadNonce: partnerSidebarToolReloadSeq,
    onSelectToolId: setPartnerSidebarToolId,
    onOpenProjectTools: (projectId, toolId) => openProjectNav(projectId, { openTools: true, toolId }),
    onOpenGlobalTools: openGlobalToolsPage,
    onToolsChanged: () => { void loadBundle(); },
    onOpenLink: openExternalLink,
  });

  useEffect(() => {
    if (!partnerToolsExt.extension && workspaceSidebarTab === "tools") {
      setWorkspaceSidebarTab("files");
    }
  }, [partnerToolsExt.extension, workspaceSidebarTab]);

  const partnerSidebarExtensions = useMemo<ConversationSidebarExtension[]>(() => [
    partnerFilesExtension,
    partnerTasksExtension,
    ...(partnerMemoryExtension ? [partnerMemoryExtension] : []),
    partnerBrowserExt.extension,
    ...(partnerToolsExt.extension ? [partnerToolsExt.extension] : []),
  ], [
    partnerFilesExtension,
    partnerTasksExtension,
    partnerMemoryExtension,
    partnerBrowserExt.extension,
    partnerToolsExt.extension,
  ]);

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
  const composerMentionDocs = useMemo<ComposerDocumentItem[]>(
    () => channelDocs.map((d) => {
      const firstLine = d.content
        .split(/\r?\n/)
        .map((line) => line.replace(/^[#>*\-+\s]+/, "").trim())
        .find(Boolean);
      return {
        id: d.id,
        title: d.title,
        kind: d.kind,
        summary: firstLine ? firstLine.slice(0, 64) : undefined,
      };
    }),
    [channelDocs],
  );

  // Invalidate short file-search cache when the conversation finishes a run or updates files
  useEffect(() => {
    workspaceFileSearchCacheRef.current.clear();
  }, [workspaceRefreshToken]);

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

  // Sync macOS menu bar tray live indicator & deliver native OS notifications on state transitions
  const prevWorkspaceMattersRef = useRef<Map<string, { phase: string; status: string }>>(new Map());
  const workspaceMattersHydratedRef = useRef(false);

  useEffect(() => {
    const activeTotal = Math.max(activeMatterCount, bundle?.activeRunCounts.total ?? 0);
    const urgentTotal = Math.max(pendingCount, inboxUrgentCount);
    void invoke("tray_update_status", {
      activeCount: activeTotal,
      urgentCount: urgentTotal,
      pendingInboxCount: inboxPendingCount,
    }).catch(() => {});
  }, [activeMatterCount, bundle?.activeRunCounts.total, inboxPendingCount, inboxUrgentCount, pendingCount]);

  useEffect(() => {
    if (!bundle) return;
    const prev = prevWorkspaceMattersRef.current;
    if (workspaceMattersHydratedRef.current) {
      for (const m of matters) {
        const before = prev.get(m.task.id);
        const wasActive = before && (
          before.phase === "triaged" || before.phase === "planning" || before.phase === "running"
          || before.phase === "recovering" || before.phase === "finalizing"
        );
        if (wasActive && m.matterPhase === "completed") {
          void invoke("desktop_notify", {
            id: `matter-done:${m.task.id}`,
            title: "任务已完成",
            subtitle: m.task.title,
            body: m.bossSummary || "点击查看交付成果",
            target: { taskId: m.task.id },
          }).catch(() => {});
        } else if (before?.phase !== "needs_boss" && m.matterPhase === "needs_boss") {
          void invoke("desktop_notify", {
            id: `matter-boss:${m.task.id}:${m.task.updatedAt}`,
            title: "有事项需要你拍板",
            subtitle: m.task.title,
            body: m.bossSummary || "伙伴正在等待你的确认",
            target: { section: "inbox" },
          }).catch(() => {});
        } else if (before?.status !== "failed" && m.task.status === "failed") {
          void invoke("desktop_notify", {
            id: `matter-failed:${m.task.id}:${m.task.updatedAt}`,
            title: "任务执行失败",
            subtitle: m.task.title,
            body: m.task.error || "点击查看报错详情并重试",
            target: { taskId: m.task.id },
          }).catch(() => {});
        }
      }
    }
    const next = new Map<string, { phase: string; status: string }>();
    for (const m of matters) {
      next.set(m.task.id, { phase: m.matterPhase, status: m.task.status });
    }
    prevWorkspaceMattersRef.current = next;
    workspaceMattersHydratedRef.current = true;
  }, [bundle, matters]);
  const matterCountByAgent = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const m of matters) {
      const involved = new Set<string>([m.ownerAgentId, ...m.collaboratorIds]);
      for (const id of involved) {
        if (!id) continue;
        counts[id] = (counts[id] ?? 0) + 1;
      }
    }
    return counts;
  }, [matters]);
  const projectNavActivity = useMemo(
    () => computeProjectNavActivityMap(matters),
    [matters],
  );

  const openTasksNav = useCallback(() => {
    setTasksRailRevealSeq((n) => n + 1);
    setTaskProjectFilter("all");
    setTaskWorkbenchView("my_turn");
    setProjectWikiActive(false);
    setProjectToolsActive(false);
    if (section !== "tasks") {
      if (tasksNavBadge.total > 0) {
        setXrayMatterId(null);
        setSelectedTaskId(null);
      }
      setSection("tasks");
      return;
    }
    if (tasksNavBadge.total > 0) {
      setXrayMatterId(null);
      setSelectedTaskId(null);
    }
  }, [section, setSection, tasksNavBadge.total]);
  openTasksNavRef.current = openTasksNav;

  const handleMovePlaybookProject = useCallback(async (playbookId: string, targetProjectId: string | null) => {
    try {
      const updated = await workspaceRpc<QuickAction>("quick_action_set_project", {
        id: playbookId,
        projectId: targetProjectId,
      });
      await loadBundle();
      const targetName = targetProjectId
        ? `项目「${projects.find((p) => p.id === targetProjectId)?.name ?? "目标项目"}」`
        : "日常通用快捷指令";
      showDotWhisper(`已将「${updated.title}」移至${targetName}`);
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadBundle, projects, showDotWhisper]);

  const openEditPlaybookDraft = useCallback((playbook: QuickAction) => {
    setPlaybookEditorDraft({
      id: playbook.id,
      projectId: playbook.projectId ?? null,
      isBuiltin: playbook.isBuiltin,
      title: playbook.title,
      description: playbook.description,
      slashSlug: playbook.slashSlug,
      agentId: playbook.agentId,
      defaultMode: playbook.defaultMode,
      promptTemplate: playbook.promptTemplate,
      showInContext: playbook.showInContext,
      acceptsInput: playbook.acceptsInput,
      acceptExtensions: playbook.acceptExtensions,
      matchApps: playbook.matchApps,
      matchUrlPatterns: playbook.matchUrlPatterns,
    });
  }, []);

  const handleDeletePlaybook = useCallback(async (playbookId: string) => {
    try {
      await workspaceRpc("quick_action_delete", { id: playbookId });
      await loadBundle();
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [loadBundle]);

  const openPartnerTasks = useCallback((agentId: string) => {
    setTaskAgentFilter(agentId);
    setTaskProjectFilter("all");
    setTaskWorkbenchView("all");
    setProjectWikiActive(false);
    setProjectToolsActive(false);
    setXrayMatterId(null);
    setSelectedTaskId(null);
    setTasksRailRevealSeq((n) => n + 1);
    setSection("tasks");
  }, [setSection]);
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

  const selectedTaskAssignee = activeAgents.find((a) => a.id === taskAssigneeId);
  const selectedTaskProject = taskProjectId && taskProjectId !== "auto"
    ? activeProjects.find((p) => p.id === taskProjectId)
    : undefined;
  const selectedSchedProject = schedProjectId ? projects.find((p) => p.id === schedProjectId) : undefined;
  const selectedWatchProject = watchProjectId ? projects.find((p) => p.id === watchProjectId) : undefined;
  const selectedSchedAgent = (bundle?.agents ?? []).find((a) => a.id === schedAgentId);

  useEffect(() => {
    const mac = navigator.platform.toLowerCase().includes("mac");
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || modal) return;
      const mod = mac ? event.metaKey : event.ctrlKey;
      if (!mod || event.altKey) return;
      const key = event.key.toLowerCase();
      if (event.shiftKey) {
        if (key === "o" && !showOrgOnboarding && !showFirstAgentOnboarding) {
          event.preventDefault();
          setOrgSwitcherOpen((open) => !open);
        }
        return;
      }
      if (key === ",") {
        event.preventDefault();
        setSection("settings");
      } else if (showOrgOnboarding || showFirstAgentOnboarding) {
        return;
      } else if (key === "1") {
        event.preventDefault();
        openTasksNav();
      } else if (key === "2") {
        event.preventDefault();
        setSection("chat");
      } else if (key === "3") {
        event.preventDefault();
        setXrayMatterId(null);
        setPartnerConfigMode(null);
        setSection("tools");
      } else if (key === "k") {
        event.preventDefault();
        setCommandPaletteOpen((open) => !open);
      } else if (key === "/" || event.code === "Slash") {
        event.preventDefault();
        setGuideModalTab((tab) => (tab ? null : "shortcuts"));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modal, openTasksNav, showFirstAgentOnboarding, showOrgOnboarding, setSection]);

  const macShortcut = navigator.platform.toLowerCase().includes("mac") ? "⌘" : "Ctrl+";
  const isOnboardingCard = showOrgOnboarding || showFirstAgentOnboarding;
  const hideSidebar = isOnboardingCard
    || ((needsFirstOrg || needsFirstAgent) && section === "settings");

  return (
    <KeylineMarkdownWorkspaceProvider
      agents={bundle?.agents ?? []}
      matters={matters}
      busyByAgent={bundle?.activeRunCounts.byAgent}
    >
    <div
      className="pp-desk"
      data-full-bleed={hideSidebar ? "true" : undefined}
      data-onboarding-canvas={isOnboardingCard ? "true" : undefined}
    >
      {/* Floating Rounded Sidebar Card (macOS System Settings Grammar) */}
      {!hideSidebar && (
        <aside className="pp-sidebar" aria-label="Keyline 主导航">
          <div className="pp-sidebar-traffic-drag" data-tauri-drag-region>
            {platformCaps.isDev && (
              <Tooltip
                className="pp-sidebar-dev-anchor"
                placement="down"
                content={platformCaps.yieldingToRelease
                  ? "Keyline Dev · 共存避让中（闪派热键、右键手势与剪贴板由正式版接管，数据目录独立隔离）"
                  : "Keyline Dev · 独立运行中（独立数据目录 dev.keyline.launcher.dev，不影响正式版）"}
                renderAnchor={(tooltipProps) => (
                  <span
                    {...tooltipProps}
                    className="pp-sidebar-dev-pill"
                    data-yielding={platformCaps.yieldingToRelease ? "true" : undefined}
                  >
                    <span className="pp-sidebar-dev-dot" aria-hidden="true" />
                    <span className="pp-sidebar-dev-label">DEV</span>
                    {platformCaps.yieldingToRelease && (
                      <>
                        <span className="pp-sidebar-dev-sep" aria-hidden="true" />
                        <span className="pp-sidebar-dev-state">避让</span>
                      </>
                    )}
                  </span>
                )}
              />
            )}
          </div>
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
            title={activeAgents.length === 0 ? "请先为当前组织添加第一位伙伴" : "新建顶层任务"}
            disabled={activeAgents.length === 0}
            onClick={() => openNewTaskModal()}
          >
            <span aria-hidden="true">+</span>
            <span>新建任务</span>
          </button>
        </div>

        <nav className="pp-sidebar-nav" aria-label="主功能导航">
          <div className="pp-sidebar-nav-primary">
            <button
              type="button"
              className="pp-nav-item"
              title={`全部任务总盘面 (${macShortcut}1)`}
              aria-current={
                !showFirstAgentOnboarding
                && section === "tasks"
                && (taskProjectFilter === "all" || taskProjectFilter === "unassigned")
                  ? "page"
                  : undefined
              }
              disabled={activeAgents.length === 0}
              onClick={openTasksNav}
            >
              <NavIcon kind="tasks" />
              <span className="pp-nav-label">任务</span>
              {tasksNavBadge.total > 0 && (
                <span className="pp-tab-badge" data-tone="warn">
                  {tasksNavBadge.total}
                </span>
              )}
            </button>

            <button
              type="button"
              className="pp-nav-item"
              title={`伙伴 (${macShortcut}2)`}
              aria-current={!showFirstAgentOnboarding && section === "chat" ? "page" : undefined}
              disabled={activeAgents.length === 0}
              onClick={() => setSection("chat")}
            >
              <NavIcon kind="chat" />
              <span className="pp-nav-label">伙伴</span>
            </button>

            <button
              type="button"
              className="pp-nav-item"
              title={`工具 (${macShortcut}3)`}
              aria-current={section === "tools" ? "page" : undefined}
              onClick={() => {
                setXrayMatterId(null);
                setPartnerConfigMode(null);
                setSection("tools");
              }}
            >
              <NavIcon kind="tools" />
              <span className="pp-nav-label">工具</span>
            </button>
          </div>

          {!showFirstAgentOnboarding && activeAgents.length > 0 && (
            <div className="pp-sidebar-projects" aria-label="项目空间">
              <div className="pp-sidebar-section-head">
                <span className="pp-sidebar-section-title">项目</span>
                <Tooltip content="新建项目（隔离目录、AGENTS.md 与 Wiki）" placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-sidebar-section-add"
                    aria-label="新建项目"
                    onClick={() => setProjectModal({ mode: "create" })}
                  >
                    +
                  </button>
                )} />
              </div>

              {activeProjects.length === 0 ? (
                <button
                  type="button"
                  className="pp-sidebar-project-empty"
                  onClick={() => setProjectModal({ mode: "create" })}
                >
                  <span aria-hidden="true">+</span>
                  <span>新建项目空间</span>
                </button>
              ) : (
                <div
                  ref={projectDrag.listRef}
                  className="pp-sidebar-project-list"
                  data-reorderable={activeProjects.length > 1 || undefined}
                  data-dragging={projectDrag.isDragging || undefined}
                >
                  {activeProjects.map((proj, projIndex) => {
                    const isSelected = section === "tasks" && taskProjectFilter === proj.id;
                    const activity = projectNavActivity.get(proj.id);
                    const dotStatus = activity?.state ?? "idle";
                    const statusSummary = formatProjectNavStatusSummary(activity);
                    const projectTooltip = [statusSummary, proj.summary || proj.defaultCwd || proj.name]
                      .filter(Boolean)
                      .join(" · ");
                    const isDraggingSelf = projectDrag.draggingAgentId === proj.id;
                    const isTaskDropHovered = taskProjectDrag.hoverProjectId === proj.id;
                    const isTaskDropTarget = isTaskDropHovered
                      && !isSameTaskProject(taskProjectDrag.dragState?.currentProjectId, proj.id);
                    const isTaskDropCurrent = isTaskDropHovered && !isTaskDropTarget;
                    return (
                      <div
                        key={proj.id}
                        ref={(node) => projectDrag.setItemRef(proj.id, node)}
                        className="pp-project-nav-wrap"
                        data-project-drop-id={proj.id}
                        data-selected={isSelected || undefined}
                        data-dragging={isDraggingSelf || undefined}
                        data-drop-target={isTaskDropTarget || undefined}
                        data-drop-current={isTaskDropCurrent || undefined}
                        style={projectDrag.getItemDragStyle(proj.id, projIndex)}
                      >
                        <button
                          type="button"
                          className="pp-nav-item pp-project-nav-item"
                          aria-current={isSelected ? "page" : undefined}
                          aria-label={statusSummary ? `${proj.name}（${statusSummary}）` : undefined}
                          title={projectTooltip}
                          draggable={false}
                          onDragStart={(e) => {
                            if (activeProjects.length > 1) e.preventDefault();
                          }}
                          onPointerDown={(e) => projectDrag.handleRowPointerDown(proj.id, e)}
                          onKeyDown={(e) => projectDrag.handleRowKeyDown(proj.id, e)}
                          onClick={() => {
                            if (projectDrag.consumeSuppressedClick()) return;
                            openProjectNav(proj.id);
                          }}
                        >
                          <span
                            className="pp-project-nav-dot"
                            data-status={dotStatus}
                            aria-hidden="true"
                          />
                          <span className="pp-nav-label">{proj.name}</span>
                        </button>
                        <Tooltip content={`项目设置 · ${proj.name}`} placement="down" renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-project-nav-edit"
                            aria-label={`编辑项目 ${proj.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setProjectModal({ mode: "edit", project: proj });
                            }}
                          >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.05" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                              <circle cx="12" cy="12" r="3" />
                            </svg>
                          </button>
                        )} />
                      </div>
                    );
                  })}
                </div>
              )}

              {archivedProjects.length > 0 && (
                <div className="pp-sidebar-archived-wrap">
                  <button
                    type="button"
                    className="pp-sidebar-archived-toggle"
                    aria-expanded={archivedProjectsOpen}
                    onClick={() => setArchivedProjectsOpen((v) => !v)}
                  >
                    <svg
                      width="9.5"
                      height="9.5"
                      viewBox="0 0 12 12"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      style={{ transform: archivedProjectsOpen ? "rotate(90deg)" : undefined, transition: "transform 120ms ease" }}
                      aria-hidden="true"
                    >
                      <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                    </svg>
                    <span>已归档 ({archivedProjects.length})</span>
                  </button>
                  {archivedProjectsOpen && (
                    <div className="pp-sidebar-project-list">
                      {archivedProjects.map((proj) => {
                        const isSelected = section === "tasks" && taskProjectFilter === proj.id;
                        const activity = projectNavActivity.get(proj.id);
                        const dotStatus = activity?.state ?? "idle";
                        const statusSummary = formatProjectNavStatusSummary(activity);
                        const archivedTooltip = ["已归档", proj.name, statusSummary]
                          .filter(Boolean)
                          .join(" · ");
                        return (
                          <div key={proj.id} className="pp-project-nav-wrap" data-selected={isSelected || undefined} data-archived="true">
                            <button
                              type="button"
                              className="pp-nav-item pp-project-nav-item"
                              aria-current={isSelected ? "page" : undefined}
                              aria-label={statusSummary ? `已归档 ${proj.name}（${statusSummary}）` : undefined}
                              title={archivedTooltip}
                              onClick={() => openProjectNav(proj.id)}
                            >
                              <span
                                className="pp-project-nav-dot"
                                data-status={dotStatus}
                                aria-hidden="true"
                              />
                              <span className="pp-nav-label">{proj.name}</span>
                            </button>
                            <Tooltip content={`项目设置 · ${proj.name}`} placement="down" renderAnchor={(props) => (
                              <button
                                {...props}
                                type="button"
                                className="pp-project-nav-edit"
                                aria-label={`编辑项目 ${proj.name}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setProjectModal({ mode: "edit", project: proj });
                                }}
                              >
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.05" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                  <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
                                  <circle cx="12" cy="12" r="3" />
                                </svg>
                              </button>
                            )} />
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </nav>

        {/* Bottom App Controls: Background Runtime Updates + Unified Guide & Settings */}
        <div className="pp-sidebar-foot">
          <RuntimeBackgroundUpdateCard />
          <button
            type="button"
            className="pp-nav-item"
            title={`使用指南与快捷键 (${macShortcut}/)`}
            onClick={() => {
              const showQuickStartFirst = !quickStartState.dismissed && !quickStartProgress.allDone;
              setGuideInitialStep("flash_launcher");
              setGuideModalTab(showQuickStartFirst ? "quickstart" : "shortcuts");
            }}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2.5 3.6A1.6 1.6 0 0 1 4.1 2H8v11.5H4.1a1.6 1.6 0 0 0-1.6 1.2V3.6Z" />
              <path d="M13.5 3.6A1.6 1.6 0 0 0 11.9 2H8v11.5h3.9a1.6 1.6 0 0 1 1.6 1.2V3.6Z" />
            </svg>
            <span className="pp-nav-label qs-sidebar-label">
              <span>使用指南</span>
              {!showFirstAgentOnboarding && activeAgents.length > 0 && !quickStartState.dismissed && !quickStartProgress.allDone && matters.length > 0 && (
                <span className="qs-sidebar-dot" aria-label={`快速上手 ${quickStartProgress.done}/${quickStartProgress.total}`} />
              )}
            </span>
            <span className="pp-foot-shortcut">{macShortcut}/</span>
          </button>
          <button
            type="button"
            className="pp-nav-item"
            title={`系统设置 (${macShortcut},)`}
            aria-current={section === "settings" ? "page" : undefined}
            onClick={() => setSection(section === "settings" ? "tasks" : "settings")}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.05" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
              <circle cx="12" cy="12" r="3" />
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
            onOpenSettings={() => {
              setSettingsPage("runtimes");
              setSection("settings");
            }}
            onDiscoverRuntimes={handleOnboardingDiscoverRuntimes}
            onCreateAgent={handleCreateFirstAgent}
          />
        )}

        {bundle && !showOrgOnboarding && !showFirstAgentOnboarding && section === "tasks" && (
          <TasksView
            matters={matters}
            projects={projects}
            tools={bundle?.tools ?? []}
            playbooks={agentPlaybooks}
            agents={bundle?.agents ?? []}
            channels={bundle?.channels ?? []}
            externalChannelLinks={bundle?.externalChannelLinks ?? []}
            inboxItems={inboxItems}
            schedules={bundle?.schedules ?? []}
            watchers={bundle?.watchers ?? []}
            githubWatchers={bundle?.githubWatchers ?? []}
            connectors={bundle?.connectors ?? []}
            endpoints={bundle?.endpoints ?? []}
            approvals={pendingApprovals}
            selectedMatterId={xrayMatterId ?? selectedTaskId}
            onSelectMatter={(matterId) => {
              setSelectedTaskId(matterId);
              setXrayMatterId(matterId);
              void loadMatterXray(matterId);
            }}
            showAutomations={taskWorkbenchView === "automations"}
            onShowAutomationsChange={(show) => setTaskWorkbenchView(show ? "automations" : "my_turn")}
            showWiki={projectWikiActive}
            onShowWikiChange={(show) => setProjectWikiActive(show)}
            showTools={projectToolsActive}
            onShowToolsChange={(show) => setProjectToolsActive(show)}
            projectToolsLaunchRequest={projectToolsLaunchRequest}
            activeCompanionToolId={activeCompanionToolId}
            onSelectProjectTool={(projectId, toolId, mode) => {
              if (mode === "companion") {
                setCompanionToolRequest({ toolId, projectId, toggle: true, nonce: Date.now() });
                return;
              }
              openProjectNav(projectId, { openTools: true, toolId });
            }}
            onOpenProjectShortcuts={(projectId) => {
              openProjectNav(projectId, { openTools: true, toolsTab: "shortcuts" });
            }}
            onOpenProjectToolsMove={(projectId) => {
              openProjectNav(projectId, { openTools: true, openMoveModal: true });
            }}
            wikiRevealRequest={wikiRevealRequest}
            onConsumeWikiRevealRequest={() => setWikiRevealRequest(null)}
            onOpenLink={openExternalLink}
            onCreateTaskFromWiki={({ projectId, initialText }) => openNewTaskModal(undefined, initialText, projectId)}
            onCreateMicroTool={(projectId) => openNewMicroToolTask({ projectId })}
            onGeneralizeMicroTool={(tool, sourceProject) => openGeneralizeMicroToolTask(tool, sourceProject)}
            onCreatePlaybook={(projectId) => {
              setPlaybookEditorDraft({
                projectId,
                defaultMode: "task",
                showInContext: true,
                acceptsInput: "any",
              });
            }}
            onRunPlaybook={(playbook) => triggerPlaybook(playbook)}
            onEditPlaybook={(playbook) => openEditPlaybookDraft(playbook)}
            onDeletePlaybook={handleDeletePlaybook}
            onPlaybookToSchedule={(playbook) => openScheduleFromPlaybook(playbook)}
            onMovePlaybookProject={handleMovePlaybookProject}
            onToolsChanged={() => { void loadBundle(); }}
            onProjectsChanged={() => { void loadBundle(); }}
            emptyGuide={!quickStartState.dismissed ? (
              <QuickStartGuideCard
                onDismiss={() => updateQuickStartState((prev) => ({ ...prev, dismissed: true }))}
                onOpenGuide={(stepId) => {
                  setGuideInitialStep(stepId ?? "flash_launcher");
                  setGuideModalTab("quickstart");
                }}
                onOpenShortcuts={() => setGuideModalTab("shortcuts")}
              />
            ) : undefined}
            projectScopedBySidebar={taskProjectFilter !== "all" && taskProjectFilter !== "unassigned"}
            revealListSeq={tasksRailRevealSeq}
            renderMatterDetail={(matterId, { sidebarToggle, headerActions }) => {
              const activeMatterSummary = xrayByMatter[matterId]?.matter ?? matters.find((m) => m.task.id === matterId);
              const matterOwner = activeMatterSummary ? agentsById.get(activeMatterSummary.ownerAgentId) : undefined;
              const matterOwnerProvider = matterOwner ? providersById.get(matterOwner.runtimeProviderId) : undefined;
              return (
                <MatterXrayView
                  headerLeading={sidebarToggle}
                  headerExtraActions={headerActions}
                  xray={xrayByMatter[matterId]}
                  fallbackMatter={matters.find((m) => m.task.id === matterId)}
                  allMatters={matters}
                  agents={bundle?.agents ?? []}
                  projects={projects}
                  approvals={pendingApprovals}
                  logsByRun={logsByRun}
                  focusedApprovalId={focusedApprovalId}
                  onConsumeFocusedApproval={() => setFocusedApprovalId(null)}
                  initialDocumentId={focusedMatterDocId}
                  onConsumeInitialDocument={() => setFocusedMatterDocId(null)}
                  ownerProvider={matterOwnerProvider}
                  safetyOverrideMode={resolveTaskSafetyOverride(matterId, activeMatterSummary)}
                  savingPartnerSafetyMode={savingPartnerSafetyMode}
                  onSelectSafetyMode={(mode) => { void handleSetMatterSafetyMode(matterId, mode); }}
                  onResetSafetyMode={() => { void handleSetMatterSafetyMode(matterId, null); }}
                  onSetPartnerDefaultSafetyMode={(ag, mode) => handleSetPartnerDefaultSafetyMode(ag, mode, { taskId: matterId })}
                  onChangeProject={handleMoveMatterToProject}
                  onCreateProject={() => setProjectModal({ mode: "create", assignMatterId: matterId })}
                  onRefresh={(rootTaskId) => {
                    void loadBundle();
                    void loadMatterXray(rootTaskId);
                  }}
                  onResolveApproval={(id, status, chosenOptionId, note, extra) => resolveApproval(id, status, chosenOptionId, note, extra)}
                  onInstructMatter={handleInstructMatter}
                  onPrioritizeFollowup={handlePrioritizeFollowup}
                  onCancelFollowup={handleCancelFollowup}
                  onStopTask={(taskId) => (
                    invoke("agent_task_stop", { taskId })
                      .then(() => Promise.all([loadBundle(), loadMatterXray(matterId)]))
                      .then(() => {})
                      .catch((f) => setError(errorText(f)))
                  )}
                  onRetryTask={(taskId) => {
                    void invoke("agent_task_retry", { taskId })
                      .then(() => Promise.all([loadBundle(), loadMatterXray(matterId)]))
                      .catch((f) => setError(errorText(f)));
                  }}
                  onDeleteTask={(matter) => setPendingDeleteMatter(matter)}
                  onLoadLogs={(runId) => { void loadRunLogs(runId); }}
                  onOpenLink={openExternalLink}
                  onMarkViewed={handleMarkMatterViewed}
                  onSetDisposition={(rootId, disp) => handleSetMatterDisposition(rootId, disp)}
                  onRequestWait={(m) => setWaitModalMatter(m)}
                  onTriggerNextAction={handleTriggerMatterNextAction}
                  runtimeProviders={bundle.providers}
                  onRetryWithRuntime={handleRetryMatterWithRuntime}
                  availableSkills={availableComposerSkills}
                  playbooks={agentPlaybooks}
                  browserSnapshot={browserSnapshot}
                  onBrowserSnapshotChange={setBrowserSnapshot}
                  onOpenBrowserSettings={openBrowserSettings}
                  preferredBrowserTabId={
                    matterBrowserReveal?.matterId === matterId
                      ? (matterBrowserReveal.tabId ?? preferredBrowserTabId)
                      : preferredBrowserTabId
                  }
                  browserRevealRequest={
                    matterBrowserReveal?.matterId === matterId ? matterBrowserReveal : null
                  }
                  onConsumeBrowserReveal={() => setMatterBrowserReveal(null)}
                  browserOccluded={browserOccluded}
                  tools={bundle?.tools ?? []}
                  companionToolRequest={companionToolRequest}
                  onConsumeCompanionToolRequest={() => setCompanionToolRequest(null)}
                  onCompanionToolStateChange={({ toolId }) => setActiveCompanionToolId(toolId)}
                  onMountedMatterChange={(mountedId) => { mountedMatterIdRef.current = mountedId; }}
                  onOpenProjectTools={(projectId, toolId) => openProjectNav(projectId, { openTools: true, toolId })}
                  onOpenGlobalTools={openGlobalToolsPage}
                  onToolsChanged={() => { void loadBundle(); }}
                />
              );
            }}
            agentFilter={taskAgentFilter}
            onAgentFilterChange={setTaskAgentFilter}
            projectFilter={taskProjectFilter}
            onProjectFilterChange={setTaskProjectFilter}
            onCreateProject={() => setProjectModal({ mode: "create" })}
            onCreateProjectForMatter={(matterId) => setProjectModal({ mode: "create", assignMatterId: matterId })}
            onEditProject={(project) => setProjectModal({ mode: "edit", project })}
            onBootstrapProject={handleBootstrapProject}
            onToggleProjectArchived={handleToggleProjectArchived}
            onOpenMatterXray={openMatterXray}
            onOpenChannel={openChannelTarget}
            onSetMatterDisposition={handleSetMatterDisposition}
            onMoveMatterToProject={handleMoveMatterToProject}
            onDeleteMatter={(matter) => setPendingDeleteMatter(matter)}
            draggingMatterId={taskProjectDrag.draggingMatterId}
            onTaskRowPointerDown={taskProjectDrag.handleTaskPointerDown}
            consumeSuppressedTaskClick={taskProjectDrag.consumeSuppressedClick}
            onResolveApproval={(id, status, chosenOptionId, note, extra) => {
              void resolveApproval(id, status, chosenOptionId, note, extra);
            }}
            onCreateTask={(assigneeId, projectId) => openNewTaskModal(assigneeId, undefined, projectId)}
            onCreateSchedule={(projectId) => openNewScheduleModal(undefined, "", projectId)}
            onEditSchedule={(schedule) => openEditScheduleModal(schedule)}
            onRunScheduleNow={(scheduleId) => handleRunScheduleNow(scheduleId)}
            onToggleSchedule={(scheduleId, enabled) => {
              void workspaceRpc("schedule_set_enabled", { scheduleId, enabled })
                .then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onDeleteSchedule={(scheduleId) => {
              void workspaceRpc("schedule_delete", { scheduleId })
                .then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onCreateWatcher={(projectId) => openNewWatcherModal(projectId)}
            onEditWatcher={(watcher) => openEditWatcherModal(watcher)}
            onToggleWatcher={(watcherId, enabled) => {
              void workspaceRpc("watcher_set_enabled", { watcherId, enabled })
                .then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onDeleteWatcher={(watcherId) => {
              void workspaceRpc("watcher_delete", { watcherId })
                .then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onScanWatcherNow={(watcherId) => handleScanWatcherNow(watcherId)}
            onCreateGitHubWatcher={(projectId) => openNewGitHubWatcherModal(projectId)}
            onEditGitHubWatcher={(gw) => openEditGitHubWatcherModal(gw)}
            onToggleGitHubWatcher={(watcherId, enabled) => {
              void workspaceRpc("github_watcher_set_enabled", { watcherId, enabled })
                .then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onDeleteGitHubWatcher={(watcherId) => {
              void workspaceRpc("github_watcher_delete", { watcherId })
                .then(() => loadBundle()).catch((f) => setError(errorText(f)));
            }}
            onPollGitHubWatcherNow={(watcherId) => handlePollGitHubWatcherNow(watcherId)}
            activeChannelId={currentChannel?.id ?? DEFAULT_CHANNEL}
            onAutomationApplied={async () => { await loadBundle(); }}
            onFineTuneAutomationDraft={openFineTuneAutomationDraft}
          />
        )}

        {!bundle && section !== "settings" && (
          <div
            style={{
              flex: 1,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 12,
              padding: 32,
              textAlign: "center",
              color: "var(--text-secondary)",
            }}
          >
            {error ? (
              <>
                <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-primary)" }}>
                  工作区未能完成连接
                </div>
                <div style={{ fontSize: 13, maxWidth: 420, lineHeight: 1.55 }}>
                  {error}
                </div>
                <Button variant="filled" onClick={() => { void loadBundle(); }}>
                  重新连接
                </Button>
              </>
            ) : (
              <div style={{ fontSize: 13 }}>正在加载工作区…</div>
            )}
          </div>
        )}

        {section === "settings" && (
          <SettingsView
            page={settingsPage}
            onChangePage={setSettingsPage}
            backLabel={needsFirstOrg ? "返回创建组织" : needsFirstAgent ? "返回添加伙伴" : undefined}
            onBack={(needsFirstOrg || needsFirstAgent) ? () => setSection("chat") : undefined}
            onOpenShortcuts={() => {
              setPendingToolsShortcuts(true);
              setSection("tools");
            }}
            onContentVisibilityChanged={() => { void loadBundle(); }}
            pendingRuntimeLoginRequest={pendingRuntimeLoginRequest}
            onConsumePendingRuntimeLogin={() => setPendingRuntimeLoginRequest(null)}
          />
        )}

        {section === "tools" && !showOrgOnboarding && (
          <ToolsWorkspaceView
            tools={bundle?.tools}
            projects={projects}
            playbooks={agentPlaybooks}
            agents={bundle?.agents ?? []}
            launchRequest={toolsLaunchRequest}
            openShortcuts={pendingToolsShortcuts}
            onConsumeOpenShortcuts={() => setPendingToolsShortcuts(false)}
            onCreateMicroTool={() => openNewMicroToolTask()}
            onGeneralizeMicroTool={(tool, sourceProject) => openGeneralizeMicroToolTask(tool, sourceProject)}
            onToolsChanged={() => { void loadBundle(); }}
            onOpenLink={openExternalLink}
            onCreatePlaybook={() => {
              setPlaybookEditorDraft({
                projectId: null,
                defaultMode: "chat",
                showInContext: true,
                acceptsInput: "any",
              });
            }}
            onEditPlaybook={(playbook) => openEditPlaybookDraft(playbook)}
            onRunPlaybook={(playbook) => triggerPlaybook(playbook)}
            onDeletePlaybook={handleDeletePlaybook}
            onPlaybookToSchedule={(playbook) => openScheduleFromPlaybook(playbook)}
            onMovePlaybookProject={handleMovePlaybookProject}
            onOpenProjectTools={(projectId, toolId) => openProjectNav(projectId, { openTools: true, toolId })}
          />
        )}

        {bundle && !showOrgOnboarding && !showFirstAgentOnboarding && section === "chat" && (() => {
          const editingPartner = partnerConfigMode?.mode === "edit"
            ? (agentsById.get(partnerConfigMode.agentId) ?? primaryAgent)
            : undefined;
          const isConfigOpen = partnerConfigMode !== null;
          const activeChannelRun = runningRun
            ?? (celebratingRunId ? bundle?.snapshot.runs.find((r) => r.id === celebratingRunId) : undefined)
            ?? (recentTerminalRunId ? bundle?.snapshot.runs.find((r) => r.id === recentTerminalRunId) : undefined);
          const activeChannelReplies = activeChannelRun && bundle
            ? bundle.snapshot.messages.filter(
              (m) => m.runId === activeChannelRun.id && m.role === "assistant" && m.text.trim().length > 0,
            )
            : [];
          const liveChatScene = derivePartnerCompanionScene({
            run: activeChannelRun,
            cliLogs: activeChannelRun ? logsByRun[activeChannelRun.id] : undefined,
            finalReplyText: activeChannelReplies.map((m) => m.text).join("\n\n"),
            hasVisibleReply: activeChannelReplies.length > 0,
            pendingApprovalCount: currentChannelApprovals.length,
            sending,
            composerHasText: Boolean(activeDraft.text.trim()),
            justCompleted: Boolean(celebratingRunId && activeChannelRun?.id === celebratingRunId),
          });
          const snapshotChannel = bundle.snapshot.channelId
            ? bundle.channels.find((ch) => ch.id === bundle.snapshot.channelId)
            : undefined;
          const stageChannel = snapshotChannel ?? currentChannel;
          const stagePrimaryAgent = stageChannel?.primaryAgentId
            ? agentsById.get(stageChannel.primaryAgentId)
            : undefined;
          const stagePartner = stagePrimaryAgent ?? secretaryAgent;
          const stageChannelId = stageChannel?.id ?? channelId;
          const stageRailOrderIndex = (() => {
            if (stageChannel) {
              const extIdx = externalChannels.findIndex((ch) => ch.id === stageChannel.id);
              if (extIdx >= 0) return directChatAgents.length + extIdx;
              const topicIdx = localTopicChannels.findIndex((ch) => ch.id === stageChannel.id);
              if (topicIdx >= 0) return directChatAgents.length + externalChannels.length + topicIdx;
            }
            if (stagePartner) {
              const directIdx = directChatAgents.findIndex((ag) => ag.id === stagePartner.id);
              if (directIdx >= 0) return directIdx;
            }
            return 0;
          })();
          const handleDotPartnerPoke = () => {
            if (liveChatScene === "thinking" || liveChatScene === "tooling" || liveChatScene === "responding") {
              showDotWhisper("正在加紧处理中，稍等一下就好～");
              return;
            }
            if (liveChatScene === "waiting") {
              showDotWhisper("下方有待你确认的事项哦");
              return;
            }
            if (liveChatScene === "completed") {
              showDotWhisper("刚刚做完啦，快看看结果～");
              return;
            }
            if (liveChatScene === "failed") {
              showDotWhisper("刚才卡了一下，可以再让我试试");
              return;
            }
            const lines = [
              "我在听，随时交代～",
              "今天想一起推进哪件事？",
              "双击我可以给我换身新装扮",
              "复杂事项也可以直接派发后台任务",
            ];
            const idx = dotPokeCountRef.current % lines.length;
            dotPokeCountRef.current += 1;
            showDotWhisper(lines[idx]!);
          };

          return (
          <div className="pp-view-shell">
            {isConfigOpen ? (
              <DeskHeader
                leading={(
                  <Button variant="glass" onClick={() => setPartnerConfigMode(null)}>
                    ← 返回对话
                  </Button>
                )}
                title={partnerConfigMode.mode === "create"
                  ? "新建伙伴"
                  : `${editingPartner?.name ?? "伙伴"} · 配置`}
              />
            ) : (
            <DeskHeader
              leading={(
                <DeskListSidebarToggle
                  open={partnerListRail.open}
                  onToggle={togglePartnerListRail}
                  label="伙伴列表"
                />
              )}
              title={currentExternalHeaderBadge
                ? currentExternalHeaderBadge.cleanTitle
                : currentChannel && isTopicChannel(currentChannel)
                  ? currentChannel.title
                  : (primaryAgent?.name ?? currentChannel?.title ?? "对话")}
              badge={(primaryAgent && activePartnerExternalChannels.length > 0) ? (
                <div className="pp-ext-switcher" ref={extSwitcherRef}>
                  <button
                    type="button"
                    className="pp-ext-switcher-trigger"
                    data-platform={currentExternalHeaderBadge?.platformKey}
                    data-scope={currentExternalHeaderBadge?.scopeKind}
                    aria-haspopup="menu"
                    aria-expanded={extSwitcherOpen}
                    onClick={() => setExtSwitcherOpen((v) => !v)}
                  >
                    {currentExternalHeaderBadge ? (
                      <>
                        <ExternalPlatformIcon
                          platformKey={currentExternalHeaderBadge.platformKey}
                          scopeKind={currentExternalHeaderBadge.scopeKind}
                          size={13}
                        />
                        <span>{currentExternalHeaderBadge.channelScopeLabel}</span>
                      </>
                    ) : (
                      <span>{`本地对话 · ${activePartnerExternalChannels.length} 个外部会话`}</span>
                    )}
                    <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="m3 4.5 3 3 3-3" />
                    </svg>
                  </button>
                  {currentExternalHeaderBadge && (
                    <span className="pp-phase-pill">{primaryAgent.name}</span>
                  )}
                  {extSwitcherOpen && (
                    <div className="pp-ext-switcher-menu" role="menu" aria-label={`${primaryAgent.name} 的全部会话`}>
                      <button
                        type="button"
                        role="menuitem"
                        className="pp-ext-switcher-item"
                        data-active={!currentExternalHeaderBadge || undefined}
                        onClick={() => {
                          setExtSwitcherOpen(false);
                          void ensureDirectChannel(primaryAgent);
                        }}
                      >
                        <span className="pp-ext-switcher-item-title">Keyline 本地主对话</span>
                        <span className="pp-conv-scope-tag">本地</span>
                      </button>
                      <div className="pp-ext-switcher-sep" role="separator" />
                      {activePartnerExternalChannels.map((ch) => {
                        const info = formatExternalChannelBadge(ch, externalChannelLinksById.get(ch.id));
                        const isCur = currentChannel?.id === ch.id;
                        return (
                          <button
                            key={ch.id}
                            type="button"
                            role="menuitem"
                            className="pp-ext-switcher-item"
                            data-active={isCur || undefined}
                            title={info.tooltip}
                            onClick={() => {
                              setExtSwitcherOpen(false);
                              setPartnerConfigMode(null);
                              setChannelId(ch.id);
                            }}
                          >
                            <span className="pp-partner-ext-icon" data-platform={info.platformKey} data-scope={info.scopeKind} aria-hidden="true">
                              <ExternalPlatformIcon platformKey={info.platformKey} scopeKind={info.scopeKind} size={14} />
                            </span>
                            <span className="pp-ext-switcher-item-copy">
                              <span className="pp-ext-switcher-item-title">{info.cleanTitle}</span>
                            </span>
                            <span
                              className="pp-conv-scope-tag"
                              data-platform={info.platformKey}
                              data-scope={info.scopeKind}
                            >
                              {info.channelScopeLabel}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : currentExternalHeaderBadge ? (
                <span className="pp-header-badge-group">
                  <span
                    className="pp-origin-pill"
                    data-platform={currentExternalHeaderBadge.platformKey}
                    data-scope={currentExternalHeaderBadge.scopeKind}
                  >
                    <ExternalPlatformIcon
                      platformKey={currentExternalHeaderBadge.platformKey}
                      scopeKind={currentExternalHeaderBadge.scopeKind}
                      size={12}
                    />
                    <span>{currentExternalHeaderBadge.channelScopeLabel}</span>
                  </span>
                  {primaryAgent && <span className="pp-phase-pill">{primaryAgent.name}</span>}
                </span>
              ) : currentChannel && isTopicChannel(currentChannel) && primaryAgent ? (
                <span className="pp-phase-pill">{primaryAgent.name}</span>
              ) : undefined}
              actions={(
                <>
                  <div className="pp-header-more" ref={chatMenuRef}>
                    <Tooltip content="更多操作" placement="down" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-topbar-icon-btn"
                        data-active={chatMenuOpen || undefined}
                        aria-label="更多操作"
                        aria-haspopup="menu"
                        aria-expanded={chatMenuOpen}
                        onClick={() => setChatMenuOpen((open) => !open)}
                      >
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                          <circle cx="8" cy="4.25" r="1.05" />
                          <circle cx="8" cy="8" r="1.05" />
                          <circle cx="8" cy="11.75" r="1.05" />
                        </svg>
                      </button>
                    )} />
                    {chatMenuOpen && (
                      <div className="pp-header-menu" role="menu" aria-label="对话操作">
                        {primaryAgent && (
                          <>
                            <button
                              type="button"
                              role="menuitem"
                              className="pp-header-menu-item"
                              onClick={() => {
                                setChatMenuOpen(false);
                                setPartnerConfigMode({ mode: "edit", agentId: primaryAgent.id });
                              }}
                            >
                              <span className="pp-header-menu-icon" aria-hidden="true">
                                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                                  <line x1="2.5" y1="4.5" x2="13.5" y2="4.5" />
                                  <circle cx="6" cy="4.5" r="1.5" fill="currentColor" stroke="none" />
                                  <line x1="2.5" y1="8" x2="13.5" y2="8" />
                                  <circle cx="10.5" cy="8" r="1.5" fill="currentColor" stroke="none" />
                                  <line x1="2.5" y1="11.5" x2="13.5" y2="11.5" />
                                  <circle cx="5" cy="11.5" r="1.5" fill="currentColor" stroke="none" />
                                </svg>
                              </span>
                              <span className="pp-header-menu-copy">
                                <span className="pp-header-menu-title">伙伴配置</span>
                                <span className="pp-header-menu-sub">引擎、形象、技能与外部连接</span>
                              </span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="pp-header-menu-item"
                              onClick={() => {
                                setChatMenuOpen(false);
                                setWorkspaceSidebarTab("memory");
                                setDocSidebarVisible(true);
                              }}
                            >
                              <span className="pp-header-menu-icon" aria-hidden="true">
                                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M5.5 3.2a2.5 2.5 0 0 0-2.5 2.5c0 .7.3 1.3.7 1.8-.5.5-.7 1.1-.7 1.8a2.5 2.5 0 0 0 2.5 2.5h.5v1h1.5v-9.6H5.5Z" />
                                  <path d="M10.5 3.2a2.5 2.5 0 0 1 2.5 2.5c0 .7-.3 1.3-.7 1.8.5.5.7 1.1.7 1.8a2.5 2.5 0 0 1-2.5 2.5H10v1H8.5v-9.6h2Z" />
                                </svg>
                              </span>
                              <span className="pp-header-menu-copy">
                                <span className="pp-header-menu-title">TA 记住的事</span>
                                <span className="pp-header-menu-sub">查看、编辑或忘掉长期记忆</span>
                              </span>
                            </button>
                            <div className="pp-header-menu-sep" role="separator" />
                          </>
                        )}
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
                            <span className="pp-header-menu-sub">清空上下文，保留历史记录</span>
                          </span>
                          <span className="pp-header-menu-kbd">/new</span>
                        </button>
                      </div>
                    )}
                  </div>
                </>
              )}
              sidePane={{
                open: docSidebarOpen,
                width: chatPaneLayout.rightWidth,
                fullscreen: workspaceSidebarFullscreen,
                resizing: workspaceSidebarResizing,
                onSlotChange: setWsHeaderSlotEl,
              }}
              pinnedActions={(
                <ConversationSidebarToggle
                  open={docSidebarOpen}
                  attentionDot={partnerBrowserExt.hasAwaitingTakeover}
                  ariaLabelOpen="打开工作区侧栏"
                  ariaLabelClose="收起工作区侧栏"
                  onToggle={() => setDocSidebarVisible(!docSidebarOpen)}
                />
              )}
            />
            )}
            <div
              ref={chatLayoutRef}
              className="pp-chat-layout"
              data-config-open={isConfigOpen || undefined}
              data-doc-open={(docSidebarOpen && !isConfigOpen) || undefined}
              data-ws-fullscreen={(docSidebarOpen && !isConfigOpen && workspaceSidebarFullscreen) || undefined}
              style={{ "--pp-ws-sidebar-width": `${chatPaneLayout.rightWidth}px` } as CSSProperties}
            >
              {isConfigOpen ? (
                <PartnerSettingsView
                  key={partnerConfigMode.mode === "create" ? "create" : `edit:${editingPartner?.id ?? ""}`}
                  embedded
                  organization={activeOrg ?? null}
                  agents={activeAgents}
                  providers={bundle?.providers ?? []}
                  activeRunCounts={bundle?.activeRunCounts ?? { total: 0, byAgent: {} }}
                  matterCountByAgent={matterCountByAgent}
                  probingCli={probing}
                  targetAgentId={editingPartner?.id}
                  startInCreateMode={partnerConfigMode.mode === "create"}
                  initialArchitectDraft={partnerConfigMode.mode === "create" ? partnerConfigMode.initialDraft : undefined}
                  initialProviderId={partnerConfigMode.mode === "create" ? partnerConfigMode.initialProviderId : undefined}
                  onClose={() => setPartnerConfigMode(null)}
                  onSavedAgent={(saved, wasCreating) => {
                    if (wasCreating) {
                      setPartnerConfigMode(null);
                      void ensureDirectChannel(saved);
                    }
                  }}
                  onSaveAgent={handleSavePartner}
                  onArchiveAgent={handleArchiveAgent}
                  onDiscoverCli={handleDiscoverCli}
                  onOpenAgentChat={(agentId) => {
                    setPartnerConfigMode(null);
                    const ag = agentsById.get(agentId);
                    if (ag) void ensureDirectChannel(ag);
                  }}
                  onOpenChannel={(targetChannelId) => {
                    setPartnerConfigMode(null);
                    setChannelId(targetChannelId);
                  }}
                  onOpenNewTask={(agentId) => openNewTaskModal(agentId)}
                  onViewPartnerTasks={(agentId) => {
                    setPartnerConfigMode(null);
                    openPartnerTasks(agentId);
                  }}
                  onOpenRemoteApprovalSettings={() => {
                    setPartnerConfigMode(null);
                    setSettingsPage("notifications");
                    setSection("settings");
                  }}
                  onOpenGlobalConnections={() => {
                    setPartnerConfigMode(null);
                    setSettingsPage("connections");
                    setSection("settings");
                  }}
                />
              ) : (
              <>
              {/* Unified Resizable Collapsible Partner Rail */}
              <DeskListSidebar
                open={partnerListRail.open}
                width={chatPaneLayout.leftWidth}
                minWidth={200}
                maxWidth={chatPaneLayout.maxLeft}
                resizing={partnerListRail.resizing}
                onResizeWidth={partnerListRail.setWidth}
                onResetWidth={partnerListRail.resetWidth}
                onResizingChange={handlePartnerRailResizingChange}
                ariaLabel="伙伴与对话列表"
                header={(
                  <label className="pp-chat-search">
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                      <circle cx="7.2" cy="7.2" r="4.6" />
                      <path d="m10.7 10.7 2.8 2.8" />
                    </svg>
                    <input
                      ref={convSearchRef}
                      type="text"
                      value={convQuery}
                      aria-label="搜索伙伴或对话"
                      placeholder={`搜索 (${macShortcut}K)`}
                      onChange={(e) => setConvQuery(e.target.value)}
                    />
                    {convQuery && (
                      <Tooltip content="清空搜索" placement="down" renderAnchor={(props) => (
                        <button {...props} type="button" className="pp-chat-search-clear" aria-label="清空搜索"
                          onClick={() => setConvQuery("")}>
                          ×
                        </button>
                      )} />
                    )}
                  </label>
                )}
                footer={(activeMatterCount > 0 || tasksNavBadge.total > 0) ? (
                  <button
                    type="button"
                    className="pp-rail-matter-btn"
                    onClick={() => {
                      setXrayMatterId(null);
                      setSelectedTaskId(null);
                      setTaskWorkbenchView("my_turn");
                      setTasksRailRevealSeq((n) => n + 1);
                      setSection("tasks");
                    }}
                  >
                    <span
                      className="pp-dot"
                      data-state={tasksNavBadge.hasUrgent ? "warn" : tasksNavBadge.total > 0 ? "ready" : "busy"}
                    />
                    <span className="pp-rail-matter-text">
                      {tasksNavBadge.total > 0
                        ? (activeMatterCount > 0
                          ? `${tasksNavBadge.total} 项待处理 · ${activeMatterCount} 项推进中`
                          : `${tasksNavBadge.total} 项待处理`)
                        : `${activeMatterCount} 项任务推进中`}
                    </span>
                    <span className="pp-mono">→</span>
                  </button>
                ) : undefined}
              >
                  <div className="pp-conv-group">
                    <div className="pp-rail-group-head">
                      <span>伙伴</span>
                      <Button variant="text" size="small" onClick={openCreatePartner}>
                        + 新建
                      </Button>
                    </div>
                    {directChatAgents.length === 0 ? (
                      <div className="pp-empty-note" style={{ padding: "12px 8px" }}>未找到匹配的伙伴</div>
                    ) : (
                      <div
                        ref={partnerDrag.listRef}
                        className="pp-partner-list"
                        data-reorderable={canReorderPartners || undefined}
                        data-dragging={partnerDrag.isDragging || undefined}
                      >
                        {directChatAgents.map((ag, agIndex) => {
                          const isDirectSelected = isExpertDirectSelected(currentChannel, ag.id);
                          const isDraggingSelf = partnerDrag.draggingAgentId === ag.id;
                          const busyCount = bundle?.activeRunCounts.byAgent[ag.id] ?? 0;
                          const p = providersById.get(ag.runtimeProviderId);
                          const dotState: "busy" | "ready" | "offline" = busyCount > 0 ? "busy" : p?.available ? "ready" : "offline";
                          const agentExts = externalChannelsByAgentId.get(ag.id) ?? [];
                          const hasSelectedExt = agentExts.some((ch) => !isConfigOpen && isExternalChannelSelected(currentChannel, ch.id));
                          const isExtExpanded = isPartnerExternalListExpanded({
                            extCount: agentExts.length,
                            hasSelectedExt,
                            hasSearchQuery: Boolean(normalizedQuery),
                            userExpanded: expandedExtPartners[ag.id],
                          });
                          const extPlatSummary = agentExts.length > 0
                            ? [...new Set(agentExts.map((ch) =>
                                formatExternalChannelBadge(ch, externalChannelLinksById.get(ch.id)).platformLabel,
                              ))].join(" / ")
                            : "";
                          const directCh = findCanonicalDirectChannel(bundle?.channels ?? [], ag.id);
                          const directPendingCount = directCh ? (pendingChatApprovalsByChannel.get(directCh.id) ?? 0) : 0;
                          const collapsedExtPendingCount = !isExtExpanded
                            ? agentExts.reduce((sum, ch) => sum + (pendingChatApprovalsByChannel.get(ch.id) ?? 0), 0)
                            : 0;
                          const rowPendingCount = directPendingCount + collapsedExtPendingCount;
                          return (
                            <div
                              key={ag.id}
                              ref={(node) => partnerDrag.setItemRef(ag.id, node)}
                              className="pp-partner-tree-item"
                              data-dragging={isDraggingSelf || undefined}
                              style={partnerDrag.getItemDragStyle(ag.id, agIndex)}
                            >
                              <div
                                className="pp-conv-row-wrap"
                                data-has-ext-toggle={agentExts.length > 0 ? (isExtExpanded ? "expanded" : "collapsed") : undefined}
                              >
                                <button
                                  type="button"
                                  className="pp-conv-row"
                                  aria-current={isDirectSelected ? "true" : undefined}
                                  draggable={false}
                                  onDragStart={(e) => {
                                    if (canReorderPartners) e.preventDefault();
                                  }}
                                  onPointerDown={(e) => partnerDrag.handleRowPointerDown(ag.id, e)}
                                  onKeyDown={(e) => partnerDrag.handleRowKeyDown(ag.id, e)}
                                  onClick={() => {
                                    if (partnerDrag.consumeSuppressedClick()) return;
                                    void ensureDirectChannel(ag);
                                  }}
                                >
                                  <PartnerAvatar
                                    agent={ag}
                                    size="sm"
                                    animated={busyCount > 0}
                                    scene={rowPendingCount > 0 ? "waiting" : busyCount > 0 ? "tooling" : "idle"}
                                    dotState={dotState}
                                  />
                                  <span className="pp-conv-copy">
                                    <span className="pp-conv-top">
                                      <span className="pp-conv-name">{ag.name}</span>
                                      {rowPendingCount > 0 && (
                                        <span
                                          className="pp-conv-approval-pill"
                                          title={`${rowPendingCount} 项待审批`}
                                        >
                                          {rowPendingCount} 待批
                                        </span>
                                      )}
                                    </span>
                                    <span className="pp-conv-sub">
                                      {ag.description || ag.roleTitle || "伙伴"}
                                    </span>
                                  </span>
                                </button>
                                {agentExts.length > 0 && (
                                  <Tooltip
                                    className="pp-partner-ext-toggle-anchor"
                                    content={`${isExtExpanded ? "收起" : "展开"} ${ag.name} 的 ${agentExts.length} 个${extPlatSummary}会话`}
                                    placement="down"
                                    renderAnchor={(props) => (
                                      <button
                                        {...props}
                                        type="button"
                                        className="pp-partner-ext-toggle"
                                        data-expanded={isExtExpanded || undefined}
                                        aria-label={`${isExtExpanded ? "收起" : "展开"} ${ag.name} 的外部会话`}
                                        aria-expanded={isExtExpanded}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setExpandedExtPartners((prev) => ({
                                            ...prev,
                                            [ag.id]: !isExtExpanded,
                                          }));
                                        }}
                                      >
                                        <span className="pp-partner-ext-count">{agentExts.length}</span>
                                        <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                          <path d="m3 4.5 3 3 3-3" />
                                        </svg>
                                      </button>
                                    )}
                                  />
                                )}
                              </div>

                              {isExtExpanded && (
                                <div className="pp-partner-ext-list" role="group" aria-label={`${ag.name} 的外部平台对话`}>
                                  {agentExts.map((ch) => {
                                    const isSelected = !isConfigOpen && isExternalChannelSelected(currentChannel, ch.id);
                                    const extInfo = formatExternalChannelBadge(ch, externalChannelLinksById.get(ch.id));
                                    const extPendingCount = pendingChatApprovalsByChannel.get(ch.id) ?? 0;
                                    return (
                                      <button
                                        key={ch.id}
                                        type="button"
                                        className="pp-partner-ext-row"
                                        aria-current={isSelected ? "true" : undefined}
                                        title={extInfo.tooltip}
                                        onClick={() => {
                                          setPartnerConfigMode(null);
                                          setChannelId(ch.id);
                                        }}
                                      >
                                        <span
                                          className="pp-partner-ext-icon"
                                          data-platform={extInfo.platformKey}
                                          data-scope={extInfo.scopeKind}
                                          aria-hidden="true"
                                        >
                                          <ExternalPlatformIcon
                                            platformKey={extInfo.platformKey}
                                            scopeKind={extInfo.scopeKind}
                                            size={14}
                                          />
                                        </span>
                                        <span className="pp-partner-ext-title">{extInfo.cleanTitle}</span>
                                        {extPendingCount > 0 ? (
                                          <span className="pp-conv-approval-pill" title={`${extPendingCount} 项待审批`}>
                                            {extPendingCount} 待批
                                          </span>
                                        ) : (
                                          <span
                                            className="pp-conv-scope-tag"
                                            data-platform={extInfo.platformKey}
                                            data-scope={extInfo.scopeKind}
                                          >
                                            {extInfo.channelScopeLabel}
                                          </span>
                                        )}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {unassignedExternalChannels.length > 0 && (
                    <div className="pp-conv-group">
                      <div className="pp-rail-group-head">
                        <span>其他外部对话</span>
                      </div>
                      {unassignedExternalChannels.map((ch) => {
                        const isSelected = !isConfigOpen && isExternalChannelSelected(currentChannel, ch.id);
                        const extInfo = formatExternalChannelBadge(ch, externalChannelLinksById.get(ch.id));
                        const extPendingCount = pendingChatApprovalsByChannel.get(ch.id) ?? 0;
                        return (
                          <div key={ch.id} className="pp-conv-row-wrap">
                            <button
                              type="button"
                              className="pp-conv-row"
                              aria-current={isSelected ? "true" : undefined}
                              title={extInfo.tooltip}
                              onClick={() => {
                                setPartnerConfigMode(null);
                                setChannelId(ch.id);
                              }}
                            >
                              <span className="pp-conv-avatar" data-size="sm" aria-hidden="true">
                                <ExternalPlatformIcon
                                  platformKey={extInfo.platformKey}
                                  scopeKind={extInfo.scopeKind}
                                  size={16}
                                />
                              </span>
                              <span className="pp-conv-copy">
                                <span className="pp-conv-top">
                                  <span className="pp-conv-name">{extInfo.cleanTitle}</span>
                                  {extPendingCount > 0 ? (
                                    <span className="pp-conv-approval-pill" title={`${extPendingCount} 项待审批`}>
                                      {extPendingCount} 待批
                                    </span>
                                  ) : (
                                    <span
                                      className="pp-conv-scope-tag"
                                      data-platform={extInfo.platformKey}
                                      data-scope={extInfo.scopeKind}
                                    >
                                      {extInfo.channelScopeLabel}
                                    </span>
                                  )}
                                </span>
                                <span className="pp-conv-sub">{`${extInfo.channelScopeLabel} · 独立对话`}</span>
                              </span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {localTopicChannels.length > 0 && (
                    <div className="pp-conv-group">
                      <div className="pp-rail-group-head">
                        <span>历史独立对话</span>
                      </div>
                      {localTopicChannels.map((ch) => {
                        const isSelected = !isConfigOpen && isTopicSelected(currentChannel, ch.id);
                        const chAgent = ch.primaryAgentId ? agentsById.get(ch.primaryAgentId) : undefined;
                        const topicPendingCount = pendingChatApprovalsByChannel.get(ch.id) ?? 0;
                        return (
                          <div key={ch.id} className="pp-conv-row-wrap">
                            <button
                              type="button"
                              className="pp-conv-row"
                              aria-current={isSelected ? "true" : undefined}
                              onClick={() => {
                                setPartnerConfigMode(null);
                                setChannelId(ch.id);
                              }}
                            >
                              <PartnerAvatar agent={chAgent} size="sm" fallbackLabel="AI" />
                              <span className="pp-conv-copy">
                                <span className="pp-conv-top">
                                  <span className="pp-conv-name">{ch.title}</span>
                                  {topicPendingCount > 0 && (
                                    <span className="pp-conv-approval-pill" title={`${topicPendingCount} 项待审批`}>
                                      {topicPendingCount} 待批
                                    </span>
                                  )}
                                </span>
                                <span className="pp-conv-sub">
                                  {chAgent ? `与 ${chAgent.name}` : "独立对话"}
                                </span>
                              </span>
                            </button>
                            <Tooltip
                              className="pp-conv-archive-anchor"
                              content="关闭对话"
                              placement="down"
                              renderAnchor={(props) => (
                                <button
                                  {...props}
                                  type="button"
                                  className="pp-conv-archive-btn"
                                  aria-label={`关闭对话 ${ch.title}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleArchiveChannel(ch);
                                  }}
                                >
                                  ×
                                </button>
                              )}
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}
              </DeskListSidebar>

              <div className="pp-chat-main agent-view" ref={chatMainRef}>

              <ChatConversationStage
                partner={stagePartner}
                channelId={stageChannelId}
                hasRuns={hasRuns}
                railOrderIndex={stageRailOrderIndex}
                scene={liveChatScene}
                whisper={dotWhisper}
                gazeContainerRef={chatMainRef}
                onPetTap={handleDotPartnerPoke}
                onPetDoubleClick={stagePartner ? () => {
                  setPartnerConfigMode({ mode: "edit", agentId: stagePartner.id });
                } : undefined}
                title={stagePartner ? `点击与 ${stagePartner.name} 互动 · 双击自定义形象` : undefined}
              >
                {({ renderHeroCompanion }) => (
                  <>
                    <div
                      className="agent-history"
                      ref={chatScroll.streamRef}
                      role="region"
                      aria-label="对话记录"
                      tabIndex={0}
                      onScroll={chatScroll.handleScroll}
                    >
                      <div
                        ref={chatScroll.contentRef}
                        key={hasRuns ? `runs-${stageChannelId}` : "empty-stage"}
                        className={`agent-history-inner${hasRuns ? " pp-conv-stream-enter" : ""}`}
                      >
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
                            {renderHeroCompanion()}
                            <div key={stageChannelId} className="pp-empty-copy-enter">
                              <h2>
                                {stageChannel && isTopicChannel(stageChannel)
                                  ? stageChannel.title
                                  : (stagePrimaryAgent?.name ? `与 ${stagePrimaryAgent.name} 对话` : (stageChannel?.title ?? "你好，有什么可以帮你？"))}
                              </h2>
                              <p>
                                {stagePrimaryAgent?.description || stagePrimaryAgent?.roleTitle || "直接提问或交代需求；需要多位伙伴协作时随时新建任务。"}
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
                            {prompts.map((msg) => {
                              const display = resolveExternalMessageDisplay(msg, currentExternalLink);
                              const originBadge = display.badge;
                              const cleanBody = display.bodyText;
                              return (
                                <article
                                  key={msg.id}
                                  data-message-id={msg.id}
                                  className="pp-user-msg-wrap"
                                  aria-label={originBadge ? `${originBadge.scopeLabel}${originBadge.senderLabel ? ` · ${originBadge.senderLabel}` : ""}` : "你"}
                                >
                                  {originBadge && (
                                    <div className="pp-user-origin-row" title={originBadge.tooltip}>
                                      <span
                                        className="pp-origin-pill"
                                        data-platform={originBadge.platformKey}
                                        data-scope={originBadge.scopeKind}
                                      >
                                        <ExternalOriginGlyph scopeKind={originBadge.scopeKind} />
                                        <span>{originBadge.scopeLabel}</span>
                                        {originBadge.chatName && (
                                          <>
                                            <span className="pp-origin-sep" aria-hidden="true">·</span>
                                            <span className="pp-origin-chat">{originBadge.chatName}</span>
                                          </>
                                        )}
                                      </span>
                                      {originBadge.senderLabel && (
                                        <span className="pp-origin-sender">{originBadge.senderLabel}</span>
                                      )}
                                    </div>
                                  )}
                                  {originBadge?.handoffSummary && (
                                    <div className="pp-origin-handoff">
                                      交接摘要：{originBadge.handoffSummary}
                                    </div>
                                  )}
                                  {Boolean(msg.attachments?.length) && (
                                    <UserMessageAttachments
                                      attachments={msg.attachments}
                                      onOpenPreview={setChatPreviewArtifact}
                                    />
                                  )}
                                  {(() => {
                                    const displayBody = stripLegacyAttachmentDisplayText(
                                      cleanBody,
                                      Boolean(msg.attachments?.length),
                                    );
                                    if (!displayBody.trim() && msg.attachments?.length) return null;
                                    return (
                                      <div className="pp-chat-user-bubble">
                                        {displayBody && (
                                          <UserMessageText
                                            text={displayBody}
                                            agents={bundle?.agents}
                                            commands={BUILTIN_SLASH_COMMANDS}
                                            playbooks={agentPlaybooks}
                                            skills={availableComposerSkills}
                                            onOpenAgent={(agentId) => {
                                              const target = agentsById.get(agentId);
                                              if (target) void ensureDirectChannel(target);
                                            }}
                                            onOpenLink={openExternalLink}
                                          />
                                        )}
                                      </div>
                                    );
                                  })()}
                                  <div className="pp-user-foot">
                                    {cleanBody.trim() && (
                                      <div className="pp-user-actions">
                                        <Tooltip
                                          content={copiedMsgId === msg.id ? "已复制" : "复制"}
                                          placement="up"
                                          renderAnchor={(props) => (
                                            <button
                                              {...props}
                                              type="button"
                                              className="pp-msg-action-btn pp-msg-icon-btn"
                                              data-copied={copiedMsgId === msg.id || undefined}
                                              aria-label={copiedMsgId === msg.id ? "已复制" : "复制"}
                                              onClick={() => { void handleCopyMessage(msg.id, cleanBody); }}
                                            >
                                              <CopyActionIcon copied={copiedMsgId === msg.id} />
                                            </button>
                                          )}
                                        />
                                      </div>
                                    )}
                                    <time className="pp-msg-rel-time">{formatRelativeDay(msg.createdAt)}</time>
                                  </div>
                                </article>
                              );
                            })}

                            {hasAssistantTurn && (
                              <div className="agent-reply pp-assistant-turn" aria-label={runAgent?.name ?? "伙伴"}>
                                <RunExecutionTrace
                                  run={run}
                                  provider={runProvider}
                                  cliLogs={logs}
                                  finalReplyText={combinedReplyText}
                                  hasVisibleReply={visibleReplies.length > 0}
                                  onLoadLogs={loadRunLogs}
                                  onOpenLink={openExternalLink}
                                  onPreviewArtifact={setChatPreviewArtifact}
                                  onPreviewToolImage={setChatPreviewToolImage}
                                  headerLeading={(
                                    <strong className="pp-assistant-name">{runAgent?.name ?? "伙伴"}</strong>
                                  )}
                                />

                                {visibleReplies.map((msg, replyIdx) => (
                                  <article key={msg.id} data-message-id={msg.id} className="pp-assistant-msg"
                                    aria-label={runAgent?.name ?? "伙伴"}>
                                    <div className="pp-assistant-body">
                                      <AgentMarkdown text={msg.text} incomplete={run.status === "running"}
                                        onOpenLink={openExternalLink} />
                                      {replyIdx === visibleReplies.length - 1
                                        && (run.status === "stopped" || run.status === "interrupted") && (
                                        <p className="pp-assistant-terminal-note" role="status">
                                          {run.error?.trim() || (run.status === "stopped" ? "已停止" : "运行已中断")}
                                        </p>
                                      )}
                                    </div>
                                    {run.status !== "running" && (
                                      <div className="pp-assistant-foot">
                                        <div className="pp-assistant-actions">
                                          <Tooltip
                                            content={copiedMsgId === msg.id ? "已复制" : "复制"}
                                            placement="up"
                                            renderAnchor={(props) => (
                                              <button
                                                {...props}
                                                type="button"
                                                className="pp-msg-action-btn pp-msg-icon-btn"
                                                data-copied={copiedMsgId === msg.id || undefined}
                                                aria-label={copiedMsgId === msg.id ? "已复制" : "复制"}
                                                onClick={() => { void handleCopyMessage(msg.id, msg.text); }}
                                              >
                                                <CopyActionIcon copied={copiedMsgId === msg.id} />
                                              </button>
                                            )}
                                          />
                                          {canManualSendToExternal && currentExternalLink && currentExternalHeaderBadge && msg.text.trim().length > 0 && (
                                            <Tooltip
                                              content={`预览并确认以机器人身份发送到${currentExternalHeaderBadge.platformLabel}`}
                                              placement="up"
                                              delay="slow"
                                              renderAnchor={(props) => (
                                                <button
                                                  {...props}
                                                  type="button"
                                                  className="pp-msg-action-btn pp-msg-ext-send-btn"
                                                  data-copied={sentExternalMsgIds[msg.id] || undefined}
                                                  onClick={() => {
                                                    setExternalSendError("");
                                                    setPendingExternalSend({
                                                      messageId: msg.id,
                                                      channelId: currentExternalLink.channelId,
                                                      platformLabel: currentExternalHeaderBadge.platformLabel,
                                                      chatTitle: currentExternalHeaderBadge.cleanTitle,
                                                      botLabel: currentExternalBotLabel || runAgent?.name || "机器人",
                                                      text: msg.text,
                                                    });
                                                  }}
                                                >
                                                  {sentExternalMsgIds[msg.id] ? (
                                                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                      <path d="M3.2 8.4 6.4 11.6 12.8 4.8" />
                                                    </svg>
                                                  ) : (
                                                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                      <path d="M14.2 2.2 7.3 9.1" />
                                                      <path d="M14.2 2.2 9.8 14.1 7.3 9.1 2.3 6.6 14.2 2.2Z" />
                                                    </svg>
                                                  )}
                                                  <span>
                                                    {sentExternalMsgIds[msg.id]
                                                      ? `已发到${currentExternalHeaderBadge.platformLabel}`
                                                      : `发到${currentExternalHeaderBadge.platformLabel}`}
                                                  </span>
                                                </button>
                                              )}
                                            />
                                          )}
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
                                    <StreamCard
                                      key={matter.task.id}
                                      as="button"
                                      category="entity"
                                      tone={
                                        matter.matterPhase === "needs_boss"
                                          ? "attention"
                                          : matter.matterPhase === "completed"
                                            ? "success"
                                            : "progress"
                                      }
                                      size="wide"
                                      interactive
                                      active={docSidebarOpen && workspaceSidebarTab === "tasks" && sidebarTaskId === matter.task.id}
                                      className="pp-inline-matter-stream-card"
                                      onClick={() => openMatterInSidebar(matter.task.id)}
                                    >
                                      <StreamCardHeader
                                        leading={(
                                          <PartnerAvatar
                                            agent={owner}
                                            size="sm"
                                            animated={
                                              matter.matterPhase === "running"
                                              || matter.matterPhase === "planning"
                                              || matter.matterPhase === "recovering"
                                              || matter.matterPhase === "finalizing"
                                              || matter.matterPhase === "needs_boss"
                                            }
                                            scene={
                                              matter.matterPhase === "needs_boss"
                                                ? "waiting"
                                                : matter.matterPhase === "planning" || matter.matterPhase === "triaged"
                                                  ? "thinking"
                                                  : matter.matterPhase === "finalizing"
                                                    ? "responding"
                                                    : matter.matterPhase === "running" || matter.matterPhase === "recovering"
                                                      ? "tooling"
                                                      : matter.matterPhase === "interrupted" || matter.matterPhase === "cancelled"
                                                        ? "interrupted"
                                                        : "idle"
                                            }
                                            fallbackLabel="AI"
                                          />
                                        )}
                                        title={matter.task.title}
                                        titleAttr={matter.task.title}
                                        subtitle={`牵头负责人：${owner?.name ?? "伙伴"}${matter.collaboratorIds.length > 0 ? ` · +${matter.collaboratorIds.length} 位协助` : ""}`}
                                        trailing={(
                                          <StreamCardPill tone={phaseMeta.tone}>
                                            <span className="pp-dot" data-state={phaseMeta.tone === "muted" ? "offline" : phaseMeta.tone} />
                                            <span>{phaseMeta.label}</span>
                                          </StreamCardPill>
                                        )}
                                      />
                                      {matter.bossSummary && (
                                        <StreamCardBody>
                                          <p>{matter.bossSummary}</p>
                                        </StreamCardBody>
                                      )}
                                      <div className="pp-matter-progress-line">
                                        <div className="pp-progress-bar">
                                          <div className="pp-progress-fill" data-tone={phaseMeta.tone} style={{ width: `${pct}%` }} />
                                        </div>
                                        <span className="pp-mono">{matter.progressDone}/{matter.progressTotal}</span>
                                        <span className="kl-sc-nav-hint">查看进度 →</span>
                                      </div>
                                    </StreamCard>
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
                                  && visibleReplies.length === 0 && (
                                  <div className="pp-assistant-body pp-assistant-terminal-note" role="status">
                                    {run.error?.trim() || (run.status === "stopped" ? "已停止" : "运行已中断")}
                                  </div>
                                )}
                                {visibleReplies.length === 0 && run.status !== "running" && (
                                  <div className="pp-assistant-foot">
                                    <div className="pp-msg-meta">
                                      <time className="pp-msg-rel-time">
                                        {formatRelativeDay(run.updatedAt || run.createdAt)}
                                      </time>
                                      {runDurationLabel && (
                                        <span className="pp-msg-duration">· 耗时 {runDurationLabel}</span>
                                      )}
                                    </div>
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

                    {chatScroll.showLatest && hasRuns && (
                      <ScrollToBottomButton onClick={() => chatScroll.scrollToBottom("smooth")} />
                    )}
                  </>
                )}
              </ChatConversationStage>

              {currentExternalHeaderBadge && (
                <div className="pp-ext-channel-banner-wrap">
                  <div className="pp-ext-channel-banner" role="status">
                    <span className="pp-ext-channel-banner-copy">
                      <ExternalOriginGlyph scopeKind={currentExternalHeaderBadge.scopeKind} />
                      <span className="pp-ext-channel-banner-text">
                        仅本地续聊，不会发回{currentExternalHeaderBadge.platformLabel}
                      </span>
                      <Tooltip
                        placement="up"
                        delay="instant"
                        className="pp-ext-channel-banner-tip"
                        content={`当前正在查看「${currentExternalHeaderBadge.platformLabel}${currentExternalHeaderBadge.scopeTag} · ${currentExternalHeaderBadge.cleanTitle}」同步记录；在此发送仅在 Keyline 本地续聊，不会直接发回${currentExternalHeaderBadge.platformLabel}。`}
                        renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="pp-ext-channel-banner-tip-btn"
                            aria-label="查看外部会话说明"
                          >
                            <svg
                              width="13"
                              height="13"
                              viewBox="0 0 16 16"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <circle cx="8" cy="8" r="6.1" />
                              <path d="M8 7.3v3.5" />
                              <circle cx="8" cy="5.1" r="0.65" fill="currentColor" stroke="none" />
                            </svg>
                          </button>
                        )}
                      />
                    </span>
                    {primaryAgent && (
                      <button
                        type="button"
                        className="pp-text-link pp-ext-channel-banner-btn"
                        onClick={() => { void ensureDirectChannel(primaryAgent); }}
                      >
                        回到本地主对话
                      </button>
                    )}
                  </div>
                </div>
              )}

              {currentChannelApprovals.length > 0 && (
                <div className="pp-chat-approval-dock-wrap">
                  <ComposerApprovalDock
                    approvals={currentChannelApprovals}
                    agentsById={agentsById}
                    focusedApprovalId={focusedApprovalId}
                    onConsumeFocusedApproval={() => setFocusedApprovalId(null)}
                    onResolve={(id, status, chosenOptionId, note, extra) => resolveApproval(id, status, chosenOptionId, note, extra)}
                    onSecretSubmitted={async () => {
                      await loadBundle();
                      if (selectedTaskId) await loadMatterXray(selectedTaskId);
                      if (sidebarTaskId && sidebarTaskId !== selectedTaskId) await loadMatterXray(sidebarTaskId);
                    }}
                  />
                </div>
              )}

              <AgentComposer
                composer={composerRef}
                draft={activeDraft}
                onDraftChange={updateDraft}
                leadingAction={currentChannel && primaryAgent ? (
                  <ExecutionSafetyModePicker
                    partnerName={primaryAgent.name}
                    partnerDefaultMode={primaryAgent.executionSafetyMode}
                    sessionOverrideMode={channelSafetyOverrides[currentChannel.id] ?? null}
                    provider={providersById.get(primaryAgent.runtimeProviderId)}
                    disabled={sending}
                    savingDefault={savingPartnerSafetyMode}
                    onSelectMode={(mode) => setChannelSafetyOverride(currentChannel.id, mode)}
                    onResetToDefault={() => setChannelSafetyOverride(currentChannel.id, null)}
                    onSetAsPartnerDefault={(mode) => handleSetPartnerDefaultSafetyMode(primaryAgent, mode, { channelId: currentChannel.id })}
                  />
                ) : undefined}
                mentionAgents={activeAgents}
                mentionPartnerMap={agentsById}
                slashCommands={BUILTIN_SLASH_COMMANDS}
                playbooks={agentPlaybooks}
                projects={projects}
                availableSkills={availableComposerSkills}
                mentionDocuments={composerMentionDocs}
                onSearchWorkspaceFiles={primaryAgent ? handleSearchWorkspaceFiles : undefined}
                onExecuteSlashAction={executeSlashAction}
                onSelectPlaybook={(playbook, remainingText) => triggerPlaybook(playbook, remainingText)}
                showCommandButtons
                label="消息"
                placeholder={currentExternalHeaderBadge
                  ? `就这段${currentExternalHeaderBadge.platformLabel}记录在本地问 ${primaryAgent?.name ?? "伙伴"}（不会发回${currentExternalHeaderBadge.platformLabel}）…`
                  : `给 ${primaryAgent?.name ?? "伙伴"} 发消息，输入 / 唤起指令，@ 引用伙伴与文件…`}
                pending={sending}
                available={Boolean(bundle && currentChannel && !sending && !runningRun && !restarting)}
                notice={error || undefined}
                showStop={Boolean(runningRun)}
                onSubmit={handleComposerSubmit}
                onOpenTask={(taskId) => openMatterInSidebar(taskId)}
                onOpenMessage={() => {}}
                runActions={runningRun ? (
                  <Tooltip
                    content={stopping ? "正在停止" : "停止"}
                    placement="up"
                    renderAnchor={(props) => (
                      <Button {...props} variant="filled" iconOnly disabled={stopping}
                        aria-label={stopping ? "正在停止" : "停止"}
                        onClick={() => { void handleStop(runningRun.id); }}>
                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                          <rect x="4" y="4" width="8" height="8" rx="1.5" />
                        </svg>
                      </Button>
                    )}
                  />
                ) : undefined}
              />
              </div>

              <ConversationSidebarDrawer
                open={docSidebarOpen}
                fullscreen={workspaceSidebarFullscreen}
                resizing={workspaceSidebarResizing}
              >
                <ConversationSidebar
                  open={docSidebarOpen}
                  contextLabel={primaryAgent?.name ?? currentChannel?.title ?? "工作区"}
                  extensions={partnerSidebarExtensions}
                  activeExtensionId={workspaceSidebarTab}
                  onActiveExtensionChange={setWorkspaceSidebarTab}
                  headerSlot={wsHeaderSlotEl}
                  width={chatPaneLayout.rightWidth}
                  minWidth={280}
                  maxWidth={chatPaneLayout.maxRight}
                  onWidthChange={updateWorkspaceSidebarWidth}
                  onResizingChange={handleWorkspaceSidebarResizingChange}
                  onResetWidth={() => updateWorkspaceSidebarWidth(360)}
                  fullscreen={workspaceSidebarFullscreen}
                  onToggleFullscreen={() => setWorkspaceSidebarFullscreen((v) => !v)}
                />
              </ConversationSidebarDrawer>
              </>
              )}
            </div>
          </div>
          );
        })()}
        </DeskHeaderProvider>
        {bundle && error && section !== "chat" && (
          <div className="pp-workspace-error-toast" role="alert">
            <span className="pp-workspace-error-toast-text">{error}</span>
            <button
              type="button"
              className="pp-workspace-error-toast-close"
              aria-label="关闭提示"
              onClick={() => setError("")}
            >
              ×
            </button>
          </div>
        )}
      </main>
      </div>

      {/* Artifact & Tool Image Preview Modals from Chat */}
      {chatPreviewArtifact && (
        <Modal
          open
          className="agent-form-modal agent-preview-modal"
          title={chatPreviewArtifact.name}
          onCancel={() => setChatPreviewArtifact(null)}
        >
          <AgentArtifactPreview
            artifact={chatPreviewArtifact}
            onClose={() => setChatPreviewArtifact(null)}
            onOpenLink={openExternalLink}
          />
        </Modal>
      )}
      {chatPreviewToolImage && (
        <Modal
          open
          className="agent-form-modal agent-preview-modal"
          title={chatPreviewToolImage.name}
          onCancel={() => setChatPreviewToolImage(null)}
        >
          <ToolImagePreview
            target={chatPreviewToolImage}
            onClose={() => setChatPreviewToolImage(null)}
            onOpenLink={openExternalLink}
          />
        </Modal>
      )}

      {/* Frameless Quick Task Composer Overlay (Shares AgentComposer directly without outer modal chrome) */}
      {modal === "task" && (
        <Modal
          open
          className="pp-quick-task-modal"
          data-state={taskModalClosing ? "closing" : "open"}
          title={taskModalIntent === "micro_tool" ? "新建微工具" : "新建任务"}
          onCancel={closeNewTaskModal}
          onPointerDown={(event) => {
            taskModalBackdropDownRef.current = event.target === event.currentTarget;
          }}
          onClick={(event) => {
            const clickedBackdrop = taskModalBackdropDownRef.current && event.target === event.currentTarget;
            taskModalBackdropDownRef.current = false;
            if (clickedBackdrop) {
              closeNewTaskModal();
            }
          }}
        >
          <AgentComposer
            className="pp-task-composer"
            composer={taskComposerRef}
            draft={taskDraft}
            onDraftChange={setTaskDraft}
            mentionAgents={activeAgents}
            mentionPartnerMap={agentsById}
            slashCommands={taskSlashCommands}
            availableSkills={taskComposerSkills}
            mentionDocuments={composerMentionDocs}
            onSearchWorkspaceFiles={taskTargetAgent ? handleSearchTaskWorkspaceFiles : undefined}
            showCommandButtons
            popoverPlacement="down"
            submitLabel={submittingTask ? "派发中…" : (taskModalIntent === "micro_tool" ? "交给伙伴制作" : "派发任务")}
            label={taskModalIntent === "micro_tool" ? "微工具需求" : "任务内容"}
            placeholder={taskModalIntent === "micro_tool"
              ? (taskProjectId === "__project_bound__"
                ? "描述你想做的小工具（可附样例文件或截图），伙伴完成后会自动出现在每个项目的「工具箱」，且各项目数据独立…"
                : selectedTaskProject
                  ? `描述你想为「${selectedTaskProject.name}」做的小工具（可附样例或截图），伙伴完成后会直接放进该项目的「工具箱」…`
                  : "描述你想做的本地小工具（可附样例文件或截图），伙伴会开发、测试并直接放进「工具」…")
              : "直接写下要推进的事、背景或交付要求，输入 / 或 @ 引用伙伴、文件与技能…"}
            pending={submittingTask}
            available={Boolean(bundle && activeAgents.length > 0 && !submittingTask)}
            showStop={false}
            onSubmit={submitTaskDraft}
            onOpenTask={() => setSection("tasks")}
            onOpenMessage={() => {}}
            leadingAction={(
              <div className="pp-quick-task-chips">
                {activeAgents.length > 1 && (
                  <CapsuleSelect
                    id="task-assignee"
                    className="pp-quick-task-chip"
                    variant="compact"
                    aria-label="负责伙伴"
                    selectedLabel={selectedTaskAssignee ? selectedTaskAssignee.name : "自动指派"}
                    value={selectedTaskAssignee ? taskAssigneeId : ""}
                    onChange={(e) => setTaskAssigneeId(e.target.value)}
                  >
                    <option value="">自动指派</option>
                    {activeAgents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </CapsuleSelect>
                )}
                {activeProjects.length > 0 && (
                  <CapsuleSelect
                    id="task-project"
                    className="pp-quick-task-chip"
                    variant="compact"
                    aria-label={taskModalIntent === "micro_tool" ? "适用范围" : "所属项目"}
                    selectedLabel={
                      taskModalIntent === "micro_tool" && taskProjectId === "__project_bound__"
                        ? "所有项目复用"
                        : selectedTaskProject
                          ? (taskModalIntent === "micro_tool" ? `仅「${selectedTaskProject.name}」` : selectedTaskProject.name)
                          : taskModalIntent === "micro_tool"
                            ? "日常通用"
                            : taskProjectId === "auto"
                              ? "自动归类"
                              : "未分类"
                    }
                    value={
                      taskModalIntent === "micro_tool" && taskProjectId === "__project_bound__"
                        ? "__project_bound__"
                        : selectedTaskProject
                          ? taskProjectId
                          : (taskModalIntent === "micro_tool" ? "" : (taskProjectId === "auto" ? "auto" : ""))
                    }
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setTaskProjectId(nextId);
                      if (nextId && nextId !== "auto" && nextId !== "__project_bound__" && !taskAssigneeId) {
                        const chosen = activeProjects.find((p) => p.id === nextId);
                        if (chosen?.defaultAgentId && activeAgents.some((a) => a.id === chosen.defaultAgentId)) {
                          setTaskAssigneeId(chosen.defaultAgentId);
                        }
                      }
                    }}
                  >
                    {taskModalIntent === "micro_tool" ? (
                      <>
                        <option value="">日常通用（不绑定项目）</option>
                        <option value="__project_bound__">所有项目复用（各项目数据独立）</option>
                        {activeProjects.map((p) => (
                          <option key={p.id} value={p.id}>仅「{p.name}」使用</option>
                        ))}
                      </>
                    ) : (
                      <>
                        <option value="auto">自动归类</option>
                        <option value="">未分类</option>
                        {activeProjects.map((p) => (
                          <option key={p.id} value={p.id}>{p.name}</option>
                        ))}
                      </>
                    )}
                  </CapsuleSelect>
                )}
                {(() => {
                  const targetTaskAgent = selectedTaskAssignee ?? secretaryAgent ?? activeAgents[0];
                  return (
                    <ExecutionSafetyModePicker
                      partnerName={targetTaskAgent?.name}
                      partnerDefaultMode={targetTaskAgent?.executionSafetyMode}
                      sessionOverrideMode={newTaskSafetyOverride}
                      scopeLabel="当前任务"
                      provider={targetTaskAgent ? providersById.get(targetTaskAgent.runtimeProviderId) : undefined}
                      disabled={submittingTask}
                      onSelectMode={(mode) => setNewTaskSafetyOverride(mode)}
                      onResetToDefault={() => setNewTaskSafetyOverride(null)}
                    />
                  );
                })()}
              </div>
            )}
          />
        </Modal>
      )}

      {/* Scheduled Task Modal — 3 primary fields + flat disclosure for advanced options */}
      {modal === "schedule" && (() => {
        const previewNextAt = computeStartsAtFromDraft(schedTiming);
        const pushEndpoints = (bundle?.endpoints ?? []).filter(
          (ep) => ep.enabled && (
            ep.platform === "feishu"
            || ep.platform === "dingtalk"
            || ep.platform === "wechat"
            || ep.platform === "wecom"
            || ep.platform === "webhook"
          ),
        );
        const microTools = (bundle?.tools ?? []).filter((t) => t.enabled && t.sourceKind !== "builtin");
        const selectedSchedTool = schedToolId
          ? microTools.find((t) => t.id === schedToolId)
          : undefined;
        const selectedSchedEndpoint = schedNotifyBindingId
          ? (pushEndpoints.find((ep) => ep.id === schedNotifyBindingId)
            ?? (bundle?.connectors ?? []).find((c) => c.binding.id === schedNotifyBindingId)?.endpoint)
          : undefined;
        const platformShort = (platform: ConnectorPlatform) => (
          platform === "feishu" ? "飞书"
            : platform === "dingtalk" ? "钉钉"
              : platform === "wechat" ? "微信"
                : platform === "wecom" ? "企业微信"
                  : platform === "github" ? "GitHub"
                    : platform === "webhook" ? "Webhook"
                      : "Reddit"
        );
        const advancedCount = countScheduleAdvancedOptions({
          notifyConnectorBindingId: schedNotifyBindingId,
          onlyNotifyOnChange: schedOnlyOnChange,
          toolId: schedToolId,
        });
        const effectiveSchedTitle = deriveScheduleTitle(schedTitle, schedText, selectedSchedTool?.title);
        const canSubmitSchedule = Boolean(effectiveSchedTitle && (schedText.trim() || schedToolId) && !submittingSchedule);

        return (
          <Modal
            open
            className="pp-org-modal pp-auto-form-modal"
            title={editingScheduleId ? "编辑定时执行" : "新建定时执行"}
            onCancel={() => {
              setEditingScheduleId(null);
              setModal(null);
            }}
            actions={(
              <div className="pp-org-modal-footer">
                <button
                  type="button"
                  className="pp-org-ghost-btn"
                  disabled={submittingSchedule}
                  onClick={() => {
                    setEditingScheduleId(null);
                    setModal(null);
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="pp-onboard-primary-btn pp-org-save-btn"
                  disabled={!canSubmitSchedule}
                  onClick={() => { void submitScheduleForm(); }}
                >
                  {submittingSchedule ? "保存中…" : editingScheduleId ? "保存" : "创建"}
                </button>
              </div>
            )}
          >
            <form className="pp-org-modal-form" onSubmit={(e) => { void submitScheduleForm(e); }}>
              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="sched-title">
                  名称
                  <span className="pp-onboard-optional">选填，留空自动生成</span>
                </label>
                <input
                  id="sched-title"
                  type="text"
                  autoFocus
                  className="pp-onboard-input"
                  value={schedTitle}
                  placeholder="例如：工作日晨报"
                  onChange={(e) => setSchedTitle(e.target.value)}
                />
              </div>

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="sched-cadence">
                  执行时间
                </label>
                <div className="pp-sched-timing-row">
                  <CapsuleSelect
                    id="sched-cadence"
                    className="pp-onboard-select pp-sched-cadence-select"
                    variant="compact"
                    selectedLabel={SCHEDULE_CADENCE_LABELS[schedTiming.cadence]}
                    value={schedTiming.cadence}
                    onChange={(e) => setSchedTiming((prev) => ({
                      ...prev,
                      cadence: e.target.value as TaskScheduleCadence,
                    }))}
                  >
                    <option value="daily">每天</option>
                    <option value="weekdays">工作日</option>
                    <option value="weekly">每周</option>
                    <option value="hourly">每小时</option>
                    <option value="once">单次</option>
                  </CapsuleSelect>
                  {schedTiming.cadence === "once" && (
                    <input
                      id="sched-date"
                      type="date"
                      aria-label="执行日期"
                      className="pp-onboard-input pp-sched-date-input"
                      value={schedTiming.dateStr}
                      onChange={(e) => setSchedTiming((prev) => ({ ...prev, dateStr: e.target.value }))}
                    />
                  )}
                  <input
                    id="sched-time"
                    type="time"
                    aria-label={schedTiming.cadence === "hourly" ? "每小时触发分钟" : "执行时间"}
                    className="pp-onboard-input pp-sched-time-input"
                    value={schedTiming.timeOfDay}
                    onChange={(e) => setSchedTiming((prev) => ({ ...prev, timeOfDay: e.target.value || "09:00" }))}
                  />
                </div>
                {schedTiming.cadence === "weekly" && (
                  <div className="pp-sched-weekday-row" role="radiogroup" aria-label="选择每周执行日">
                    {([1, 2, 3, 4, 5, 6, 0] as const).map((dayIdx) => (
                      <button
                        key={dayIdx}
                        type="button"
                        role="radio"
                        aria-checked={schedTiming.weekday === dayIdx}
                        className="pp-sched-weekday-pill"
                        onClick={() => setSchedTiming((prev) => ({ ...prev, weekday: dayIdx }))}
                      >
                        {WEEKDAY_LABELS[dayIdx]}
                      </button>
                    ))}
                  </div>
                )}
                <span className="pp-sched-next-hint">
                  下次执行：{formatNextRunLabel(previewNextAt)}
                  {schedTiming.cadence === "hourly" ? " · 按所选分钟每小时运行" : ""}
                </span>
              </div>

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="sched-text">
                  做什么
                  {selectedSchedTool && (
                    <span className="pp-auto-linked-chip">
                      小工具：{selectedSchedTool.title}
                    </span>
                  )}
                </label>
                <textarea
                  id="sched-text"
                  className="pp-onboard-textarea"
                  rows={3}
                  required={!schedToolId}
                  value={schedText}
                  placeholder={schedToolId
                    ? "选填：补充需要伙伴进一步分析或整理的要求"
                    : "例如：汇总昨日重要消息与代码进展，整理成简报"}
                  onChange={(e) => setSchedText(e.target.value)}
                />
              </div>

              <div className="pp-project-advanced-wrap">
                <button
                  type="button"
                  className="pp-project-advanced-toggle"
                  aria-expanded={schedShowMore}
                  onClick={() => setSchedShowMore((v) => !v)}
                >
                  <svg
                    width="10"
                    height="10"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    style={{ transform: schedShowMore ? "rotate(90deg)" : undefined, transition: "transform 120ms ease" }}
                    aria-hidden="true"
                  >
                    <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                  </svg>
                  <span>更多设置</span>
                  {!schedShowMore && advancedCount > 0 && (
                    <span className="pp-auto-advanced-badge">已设 {advancedCount} 项</span>
                  )}
                </button>

                {schedShowMore && (
                  <div className="pp-project-advanced-body">
                    <div className={activeProjects.length > 0 || selectedSchedProject ? "pp-auto-modal-grid" : undefined}>
                      <div className="pp-onboard-field">
                        <label className="pp-onboard-label" htmlFor="sched-agent">负责伙伴</label>
                        <CapsuleSelect
                          id="sched-agent"
                          className="pp-onboard-select"
                          variant="compact"
                          selectedLabel={selectedSchedAgent ? selectedSchedAgent.name : "自动指派"}
                          value={schedAgentId}
                          onChange={(e) => setSchedAgentId(e.target.value)}
                        >
                          {(bundle?.agents ?? []).filter((a) => !a.archived).map((a) => (
                            <option key={a.id} value={a.id}>{a.name}</option>
                          ))}
                        </CapsuleSelect>
                      </div>

                      {(activeProjects.length > 0 || selectedSchedProject) && (
                        <div className="pp-onboard-field">
                          <label className="pp-onboard-label" htmlFor="sched-project">所属项目</label>
                          <CapsuleSelect
                            id="sched-project"
                            className="pp-onboard-select"
                            variant="compact"
                            selectedLabel={selectedSchedProject ? selectedSchedProject.name : "不归属项目"}
                            value={selectedSchedProject ? schedProjectId : ""}
                            onChange={(e) => setSchedProjectId(e.target.value)}
                          >
                            <option value="">不归属项目</option>
                            {projects.filter((p) => !p.archived || p.id === selectedSchedProject?.id).map((p) => (
                              <option key={p.id} value={p.id}>{p.archived ? `${p.name}（已归档）` : p.name}</option>
                            ))}
                          </CapsuleSelect>
                        </div>
                      )}
                    </div>

                    {pushEndpoints.length > 0 && (
                      <div className={schedNotifyBindingId && selectedSchedEndpoint?.platform !== "webhook" ? "pp-auto-modal-grid" : undefined}>
                        <div className="pp-onboard-field">
                          <label className="pp-onboard-label" htmlFor="sched-connector">完成后推送</label>
                          <CapsuleSelect
                            id="sched-connector"
                            className="pp-onboard-select"
                            variant="compact"
                            selectedLabel={selectedSchedEndpoint ? `${platformShort(selectedSchedEndpoint.platform)} · ${selectedSchedEndpoint.label}` : "仅保留在工作台"}
                            value={selectedSchedEndpoint?.id ?? schedNotifyBindingId}
                            onChange={(e) => setSchedNotifyBindingId(e.target.value)}
                          >
                            <option value="">仅保留在工作台</option>
                            {pushEndpoints.map((ep) => (
                              <option key={ep.id} value={ep.id}>
                                {platformShort(ep.platform)} · {ep.label}
                              </option>
                            ))}
                          </CapsuleSelect>
                        </div>
                        {schedNotifyBindingId && selectedSchedEndpoint?.platform !== "webhook" && (
                          <div className="pp-onboard-field">
                            <label className="pp-onboard-label" htmlFor="sched-chat-id">
                              指定群 / 会话 ID
                              <span className="pp-onboard-optional">选填</span>
                            </label>
                            <input
                              id="sched-chat-id"
                              type="text"
                              className="pp-onboard-input"
                              value={schedNotifyChatId}
                              placeholder="留空发给最近会话"
                              onChange={(e) => setSchedNotifyChatId(e.target.value)}
                            />
                          </div>
                        )}
                      </div>
                    )}

                    <div className="pp-auto-flat-switch">
                      <div className="pp-auto-flat-switch-copy">
                        <span className="pp-auto-flat-switch-title">仅结果有变化时提醒</span>
                        <span className="pp-auto-flat-switch-sub">与上次一致时自动静默，不打扰</span>
                      </div>
                      <Switch
                        checked={schedOnlyOnChange}
                        aria-label="仅结果有变化时提醒"
                        onChange={(e) => setSchedOnlyOnChange(e.target.checked)}
                      />
                    </div>

                    {selectedSchedTool && (
                      <div className="pp-auto-readonly-link">
                        <span className="pp-auto-readonly-link-copy">
                          已挂接小工具：{selectedSchedTool.title}
                        </span>
                        <button
                          type="button"
                          className="pp-text-link"
                          onClick={() => {
                            setSchedToolId("");
                            setSchedToolInputJson("");
                            setSchedToolGateMode("always");
                          }}
                        >
                          解除
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </form>
          </Modal>
        );
      })()}

      {/* Folder Auto-Watcher Modal — 3 primary fields + flat disclosure for advanced options */}
      {modal === "watcher" && (() => {
        const pushEndpoints = (bundle?.endpoints ?? []).filter(
          (ep) => ep.enabled && (
            ep.platform === "feishu"
            || ep.platform === "dingtalk"
            || ep.platform === "wechat"
            || ep.platform === "wecom"
            || ep.platform === "webhook"
          ),
        );
        const microTools = (bundle?.tools ?? []).filter((t) => t.enabled && t.sourceKind !== "builtin");
        const selectedWatchAgent = (bundle?.agents ?? []).find((a) => a.id === watchAgentId);
        const selectedWatchTool = watchToolId
          ? microTools.find((t) => t.id === watchToolId)
          : undefined;
        const selectedWatchEndpoint = watchNotifyBindingId
          ? (pushEndpoints.find((ep) => ep.id === watchNotifyBindingId)
            ?? (bundle?.connectors ?? []).find((c) => c.binding.id === watchNotifyBindingId)?.endpoint)
          : undefined;
        const platformShort = (platform: ConnectorPlatform) => (
          platform === "feishu" ? "飞书"
            : platform === "dingtalk" ? "钉钉"
              : platform === "wechat" ? "微信"
                : platform === "wecom" ? "企业微信"
                  : platform === "github" ? "GitHub"
                    : platform === "webhook" ? "Webhook"
                      : "Reddit"
        );
        const normalizedExtKey = normalizeExtensionListKey(watchExtensionsText);
        const hasCustomExt = Boolean(watchExtensionsText.trim() && !isPresetWatcherExtensions(watchExtensionsText));
        const advancedCount = countWatcherAdvancedOptions({
          extensionsText: watchExtensionsText,
          globPattern: watchGlobPattern,
          recursive: watchRecursive,
          notifyConnectorBindingId: watchNotifyBindingId,
          toolId: watchToolId,
        });
        const canSubmitWatcher = Boolean(watchFolderPath.trim() && !submittingWatcher);

        return (
          <Modal
            open
            className="pp-org-modal pp-auto-form-modal"
            title={editingWatcherId ? "编辑文件夹触发" : "新建文件夹触发"}
            onCancel={() => {
              setEditingWatcherId(null);
              setModal(null);
            }}
            actions={(
              <div className="pp-org-modal-footer">
                <button
                  type="button"
                  className="pp-org-ghost-btn"
                  disabled={submittingWatcher}
                  onClick={() => {
                    setEditingWatcherId(null);
                    setModal(null);
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="pp-onboard-primary-btn pp-org-save-btn"
                  disabled={!canSubmitWatcher}
                  onClick={() => { void submitWatcherForm(); }}
                >
                  {submittingWatcher ? "保存中…" : editingWatcherId ? "保存" : "开启"}
                </button>
              </div>
            )}
          >
            <form className="pp-org-modal-form" onSubmit={(e) => { void submitWatcherForm(e); }}>
              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="watch-folder">
                  监听文件夹
                  <span className="pp-onboard-optional">仅处理之后新增的文件</span>
                </label>
                <div className="pp-project-dir-row">
                  <input
                    id="watch-folder"
                    type="text"
                    required
                    className="pp-onboard-input"
                    value={watchFolderPath}
                    placeholder="选择本地文件夹"
                    onChange={(e) => setWatchFolderPath(e.target.value)}
                  />
                  <button
                    type="button"
                    className="pp-org-ghost-btn pp-project-dir-btn"
                    disabled={pickingWatchDir || submittingWatcher}
                    onClick={() => { void pickWatcherDirectory(); }}
                  >
                    {pickingWatchDir ? "选择中…" : "选择目录"}
                  </button>
                </div>
              </div>

              <div className="pp-onboard-field">
                <label className="pp-onboard-label">文件类型</label>
                <div className="pp-ext-preset-row">
                  {WATCHER_EXTENSION_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      className="pp-vibe-idea-chip"
                      data-active={normalizedExtKey === normalizeExtensionListKey(preset.value) || undefined}
                      onClick={() => setWatchExtensionsText(preset.value)}
                    >
                      {preset.label}
                    </button>
                  ))}
                  {hasCustomExt && (
                    <button
                      type="button"
                      className="pp-vibe-idea-chip"
                      data-active="true"
                      onClick={() => setWatchShowMore(true)}
                    >
                      自定义
                    </button>
                  )}
                </div>
              </div>

              <div className="pp-onboard-field">
                <label className="pp-onboard-label" htmlFor="watch-prompt">
                  有新文件时做什么
                  {selectedWatchTool && (
                    <span className="pp-auto-linked-chip">
                      小工具：{selectedWatchTool.title}
                    </span>
                  )}
                </label>
                <textarea
                  id="watch-prompt"
                  className="pp-onboard-textarea"
                  rows={3}
                  value={watchPrompt}
                  placeholder={watchToolId
                    ? "选填：补充需要伙伴进一步分析的要求"
                    : "例如：提取发票金额、开票日期与抬头并整理成清单"}
                  onChange={(e) => setWatchPrompt(e.target.value)}
                />
              </div>

              <div className="pp-project-advanced-wrap">
                <button
                  type="button"
                  className="pp-project-advanced-toggle"
                  aria-expanded={watchShowMore}
                  onClick={() => setWatchShowMore((v) => !v)}
                >
                  <svg
                    width="10"
                    height="10"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    style={{ transform: watchShowMore ? "rotate(90deg)" : undefined, transition: "transform 120ms ease" }}
                    aria-hidden="true"
                  >
                    <path d="m4.3 2.5 3.5 3.5-3.5 3.5" />
                  </svg>
                  <span>更多设置</span>
                  {!watchShowMore && advancedCount > 0 && (
                    <span className="pp-auto-advanced-badge">已设 {advancedCount} 项</span>
                  )}
                </button>

                {watchShowMore && (
                  <div className="pp-project-advanced-body">
                    <div className="pp-auto-modal-grid">
                      <div className="pp-onboard-field">
                        <label className="pp-onboard-label" htmlFor="watch-title">
                          规则名称
                          <span className="pp-onboard-optional">选填</span>
                        </label>
                        <input
                          id="watch-title"
                          type="text"
                          className="pp-onboard-input"
                          value={watchTitle}
                          placeholder="留空按文件夹自动命名"
                          onChange={(e) => setWatchTitle(e.target.value)}
                        />
                      </div>
                      <div className="pp-onboard-field">
                        <label className="pp-onboard-label" htmlFor="watch-agent">负责伙伴</label>
                        <CapsuleSelect
                          id="watch-agent"
                          className="pp-onboard-select"
                          variant="compact"
                          selectedLabel={selectedWatchAgent ? selectedWatchAgent.name : "自动指派"}
                          value={watchAgentId}
                          onChange={(e) => setWatchAgentId(e.target.value)}
                        >
                          {(bundle?.agents ?? []).filter((a) => !a.archived).map((a) => (
                            <option key={a.id} value={a.id}>{a.name}</option>
                          ))}
                        </CapsuleSelect>
                      </div>
                    </div>

                    {(activeProjects.length > 0 || selectedWatchProject) && (
                      <div className="pp-onboard-field">
                        <label className="pp-onboard-label" htmlFor="watch-project">所属项目</label>
                        <CapsuleSelect
                          id="watch-project"
                          className="pp-onboard-select"
                          variant="compact"
                          selectedLabel={selectedWatchProject ? selectedWatchProject.name : "不归属项目"}
                          value={selectedWatchProject ? watchProjectId : ""}
                          onChange={(e) => setWatchProjectId(e.target.value)}
                        >
                          <option value="">不归属项目</option>
                          {projects.filter((p) => !p.archived || p.id === selectedWatchProject?.id).map((p) => (
                            <option key={p.id} value={p.id}>{p.archived ? `${p.name}（已归档）` : p.name}</option>
                          ))}
                        </CapsuleSelect>
                      </div>
                    )}

                    <div className="pp-auto-modal-grid">
                      <div className="pp-onboard-field">
                        <label className="pp-onboard-label" htmlFor="watch-exts">
                          自定义文件后缀
                          <span className="pp-onboard-optional">选填</span>
                        </label>
                        <input
                          id="watch-exts"
                          type="text"
                          className="pp-onboard-input"
                          value={watchExtensionsText}
                          placeholder="例如 .pdf, .csv, .png"
                          onChange={(e) => setWatchExtensionsText(e.target.value)}
                        />
                      </div>
                      <div className="pp-onboard-field">
                        <label className="pp-onboard-label" htmlFor="watch-glob">
                          文件名匹配
                          <span className="pp-onboard-optional">选填</span>
                        </label>
                        <input
                          id="watch-glob"
                          type="text"
                          className="pp-onboard-input"
                          value={watchGlobPattern}
                          placeholder="例如 invoice-*.pdf"
                          onChange={(e) => setWatchGlobPattern(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="pp-auto-flat-switch">
                      <div className="pp-auto-flat-switch-copy">
                        <span className="pp-auto-flat-switch-title">包含子文件夹</span>
                        <span className="pp-auto-flat-switch-sub">同时监听下一级子目录中的新文件</span>
                      </div>
                      <Switch
                        checked={watchRecursive}
                        aria-label="包含子文件夹"
                        onChange={(e) => setWatchRecursive(e.target.checked)}
                      />
                    </div>

                    {pushEndpoints.length > 0 && (
                      <div className={watchNotifyBindingId && selectedWatchEndpoint?.platform !== "webhook" ? "pp-auto-modal-grid" : undefined}>
                        <div className="pp-onboard-field">
                          <label className="pp-onboard-label" htmlFor="watch-connector">完成后推送</label>
                          <CapsuleSelect
                            id="watch-connector"
                            className="pp-onboard-select"
                            variant="compact"
                            selectedLabel={selectedWatchEndpoint ? `${platformShort(selectedWatchEndpoint.platform)} · ${selectedWatchEndpoint.label}` : "仅保留在工作台"}
                            value={selectedWatchEndpoint?.id ?? watchNotifyBindingId}
                            onChange={(e) => setWatchNotifyBindingId(e.target.value)}
                          >
                            <option value="">仅保留在工作台</option>
                            {pushEndpoints.map((ep) => (
                              <option key={ep.id} value={ep.id}>
                                {platformShort(ep.platform)} · {ep.label}
                              </option>
                            ))}
                          </CapsuleSelect>
                        </div>
                        {watchNotifyBindingId && selectedWatchEndpoint?.platform !== "webhook" && (
                          <div className="pp-onboard-field">
                            <label className="pp-onboard-label" htmlFor="watch-chat-id">
                              指定群 / 会话 ID
                              <span className="pp-onboard-optional">选填</span>
                            </label>
                            <input
                              id="watch-chat-id"
                              type="text"
                              className="pp-onboard-input"
                              value={watchNotifyChatId}
                              placeholder="留空发给最近会话"
                              onChange={(e) => setWatchNotifyChatId(e.target.value)}
                            />
                          </div>
                        )}
                      </div>
                    )}

                    {selectedWatchTool && (
                      <div className="pp-auto-readonly-link">
                        <span className="pp-auto-readonly-link-copy">
                          已挂接小工具：{selectedWatchTool.title}
                        </span>
                        <button
                          type="button"
                          className="pp-text-link"
                          onClick={() => {
                            setWatchToolId("");
                            setWatchToolGateMode("always");
                          }}
                        >
                          解除
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </form>
          </Modal>
        );
      })()}

      {/* GitHub Repository Watcher Modal */}
      {modal === "github_watcher" && (() => {
        const ghEndpoints = (bundle?.endpoints ?? []).filter((ep) => ep.platform === "github");
        const pushEndpoints = (bundle?.endpoints ?? []).filter(
          (ep) => ep.enabled && (
            ep.platform === "feishu"
            || ep.platform === "dingtalk"
            || ep.platform === "wechat"
            || ep.platform === "wecom"
            || ep.platform === "webhook"
          ),
        );
        const selectedGhEp = ghEndpoints.find((ep) => ep.id === ghWatchEndpointId);
        const selectedGhAgent = (bundle?.agents ?? []).find((a) => a.id === ghWatchAgentId);
        const selectedGhProject = ghWatchProjectId ? projects.find((p) => p.id === ghWatchProjectId) : undefined;
        const selectedGhNotify = ghWatchNotifyRef ? pushEndpoints.find((ep) => ep.id === ghWatchNotifyRef) : undefined;
        const canSubmitGh = Boolean(ghWatchEndpointId && ghWatchRepo.trim() && !submittingGhWatcher);
        const toggleGhEvent = (ev: GitHubWatchEventType) => {
          setGhWatchEvents((prev) => {
            const exists = prev.includes(ev);
            const next = exists ? prev.filter((item) => item !== ev) : [...prev, ev];
            return next.length ? next : [ev];
          });
        };
        return (
          <Modal
            open
            className="pp-org-modal pp-auto-form-modal"
            title={editingGhWatcherId ? "编辑 GitHub 仓库监听" : "新建 GitHub 仓库监听"}
            onCancel={() => {
              setEditingGhWatcherId(null);
              setModal(null);
            }}
            actions={(
              <div className="pp-org-modal-footer">
                <button
                  type="button"
                  className="pp-org-ghost-btn"
                  disabled={submittingGhWatcher}
                  onClick={() => {
                    setEditingGhWatcherId(null);
                    setModal(null);
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="pp-onboard-primary-btn pp-org-save-btn"
                  disabled={!canSubmitGh}
                  onClick={() => { void submitGitHubWatcherForm(); }}
                >
                  {submittingGhWatcher ? "保存中…" : editingGhWatcherId ? "保存修改" : "开启监听"}
                </button>
              </div>
            )}
          >
            <form className="pp-org-form" onSubmit={(e) => { void submitGitHubWatcherForm(e); }}>
              {ghEndpoints.length === 0 ? (
                <div className="pp-set-card" style={{ padding: 16 }}>
                  <div className="pp-set-copy" style={{ gap: 6 }}>
                    <span className="pp-set-label">尚未接入 GitHub 账号</span>
                    <span className="pp-set-desc">
                      请先在「设置 → 外部连接」接入至少 1 个 GitHub 账号（支持多账号与 gh CLI 一键导入），再来配置仓库监听。
                    </span>
                    <div style={{ marginTop: 8 }}>
                      <Button
                        variant="filled"
                        size="small"
                        type="button"
                        onClick={() => {
                          setModal(null);
                          setSettingsPage("connections");
                          setSection("settings");
                        }}
                      >
                        前往「外部连接」接入 GitHub →
                      </Button>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  <div className="pp-auto-modal-grid">
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="gh-watch-endpoint">GitHub 账号</label>
                      <CapsuleSelect
                        id="gh-watch-endpoint"
                        className="pp-onboard-select"
                        variant="compact"
                        selectedLabel={selectedGhEp ? `${selectedGhEp.label}${selectedGhEp.config.githubLogin ? ` (@${selectedGhEp.config.githubLogin})` : ""}` : "选择账号"}
                        value={ghWatchEndpointId}
                        onChange={(e) => setGhWatchEndpointId(e.target.value)}
                      >
                        {ghEndpoints.map((ep) => (
                          <option key={ep.id} value={ep.id}>
                            {ep.label}{ep.config.githubLogin ? ` (@${ep.config.githubLogin})` : ""}{!ep.enabled ? "（已停用）" : ""}
                          </option>
                        ))}
                      </CapsuleSelect>
                    </div>

                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label" htmlFor="gh-watch-agent">负责伙伴</label>
                      <CapsuleSelect
                        id="gh-watch-agent"
                        className="pp-onboard-select"
                        variant="compact"
                        selectedLabel={selectedGhAgent ? selectedGhAgent.name : "自动指派"}
                        value={ghWatchAgentId}
                        onChange={(e) => setGhWatchAgentId(e.target.value)}
                      >
                        <option value="">自动指派</option>
                        {(bundle?.agents ?? []).filter((a) => !a.archived).map((a) => (
                          <option key={a.id} value={a.id}>{a.name}</option>
                        ))}
                      </CapsuleSelect>
                    </div>
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label" htmlFor="gh-watch-repo">
                      目标仓库（owner/repo）
                      {loadingGhRepos && <span className="pp-onboard-optional">加载仓库列表中…</span>}
                    </label>
                    <input
                      id="gh-watch-repo"
                      type="text"
                      list="gh-watch-repo-datalist"
                      className="pp-onboard-input"
                      value={ghWatchRepo}
                      placeholder="例如 octocat/hello-world 或直接选择下拉项"
                      onChange={(e) => setGhWatchRepo(e.target.value)}
                    />
                    <datalist id="gh-watch-repo-datalist">
                      {ghReposOptions.map((r) => (
                        <option key={r.fullName} value={r.fullName}>
                          {r.private ? "🔒 " : ""}{r.description ? `${r.fullName} — ${r.description.slice(0, 60)}` : r.fullName}
                        </option>
                      ))}
                    </datalist>
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">触发事件</label>
                    <div className="pp-set-pills">
                      {([
                        ["issues_opened", "新 Issue"],
                        ["issue_comments", "Issue 新评论"],
                        ["pr_opened", "新 PR"],
                        ["pr_comments", "PR 新评论"],
                      ] as const).map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          className="pp-set-pill"
                          aria-pressed={ghWatchEvents.includes(key)}
                          onClick={() => toggleGhEvent(key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">回复方式</label>
                    <div className="pp-set-pills">
                      {([
                        ["require_approval", "审批后回复 GitHub（推荐）"],
                        ["auto_reply", "自动直接回复 GitHub"],
                        ["notify_only", "仅分析并汇报（不发评论）"],
                      ] as const).map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          className="pp-set-pill"
                          aria-pressed={ghWatchReplyMode === key}
                          onClick={() => setGhWatchReplyMode(key)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="pp-auto-advanced">
                    <button
                      type="button"
                      className="pp-auto-advanced-toggle"
                      aria-expanded={ghWatchAdvancedOpen}
                      onClick={() => setGhWatchAdvancedOpen((v) => !v)}
                    >
                      <span>更多选项（标题 / 标签过滤 / 轮询间隔 / 附加要求）</span>
                      <span>{ghWatchAdvancedOpen ? "收起" : "展开"}</span>
                    </button>
                    {ghWatchAdvancedOpen && (
                      <div className="pp-auto-advanced-body">
                        <div className="pp-auto-modal-grid">
                          <div className="pp-onboard-field">
                            <label className="pp-onboard-label" htmlFor="gh-watch-title">规则名称（选填）</label>
                            <input
                              id="gh-watch-title"
                              type="text"
                              className="pp-onboard-input"
                              value={ghWatchTitle}
                              placeholder={ghWatchRepo ? `监听 ${ghWatchRepo}` : "自动按仓库名生成"}
                              onChange={(e) => setGhWatchTitle(e.target.value)}
                            />
                          </div>
                          <div className="pp-onboard-field">
                            <label className="pp-onboard-label" htmlFor="gh-watch-poll">轮询间隔（秒）</label>
                            <input
                              id="gh-watch-poll"
                              type="number"
                              min={30}
                              max={3600}
                              className="pp-onboard-input"
                              value={ghWatchPollSec}
                              onChange={(e) => setGhWatchPollSec(Number(e.target.value) || 120)}
                            />
                          </div>
                        </div>

                        <div className="pp-onboard-field">
                          <label className="pp-onboard-label" htmlFor="gh-watch-labels">
                            仅监听指定标签（逗号分隔，留空监听全部）
                          </label>
                          <input
                            id="gh-watch-labels"
                            type="text"
                            className="pp-onboard-input"
                            value={ghWatchLabels}
                            placeholder="例如 bug, help wanted"
                            onChange={(e) => setGhWatchLabels(e.target.value)}
                          />
                        </div>

                        <div className="pp-onboard-field">
                          <label className="pp-onboard-label" htmlFor="gh-watch-prompt">给伙伴的附加处理指令（选填）</label>
                          <textarea
                            id="gh-watch-prompt"
                            className="pp-onboard-input"
                            rows={2}
                            value={ghWatchPrompt}
                            placeholder="例如：优先定位报错模块、给出复现步骤确认问题，回答保持礼貌简洁。"
                            onChange={(e) => setGhWatchPrompt(e.target.value)}
                          />
                        </div>

                        <div className="pp-auto-modal-grid">
                          {(activeProjects.length > 0 || selectedGhProject) && (
                            <div className="pp-onboard-field">
                              <label className="pp-onboard-label" htmlFor="gh-watch-project">所属项目</label>
                              <CapsuleSelect
                                id="gh-watch-project"
                                className="pp-onboard-select"
                                variant="compact"
                                selectedLabel={selectedGhProject ? selectedGhProject.name : "不归属项目"}
                                value={selectedGhProject ? ghWatchProjectId : ""}
                                onChange={(e) => setGhWatchProjectId(e.target.value)}
                              >
                                <option value="">不归属项目</option>
                                {projects.filter((p) => !p.archived || p.id === selectedGhProject?.id).map((p) => (
                                  <option key={p.id} value={p.id}>{p.archived ? `${p.name}（已归档）` : p.name}</option>
                                ))}
                              </CapsuleSelect>
                            </div>
                          )}

                          {pushEndpoints.length > 0 && (
                            <div className="pp-onboard-field">
                              <label className="pp-onboard-label" htmlFor="gh-watch-notify">完成后推送</label>
                              <CapsuleSelect
                                id="gh-watch-notify"
                                className="pp-onboard-select"
                                variant="compact"
                                selectedLabel={selectedGhNotify ? selectedGhNotify.label : "仅保留在工作台"}
                                value={ghWatchNotifyRef}
                                onChange={(e) => setGhWatchNotifyRef(e.target.value)}
                              >
                                <option value="">仅保留在工作台</option>
                                {pushEndpoints.map((ep) => (
                                  <option key={ep.id} value={ep.id}>{ep.label}</option>
                                ))}
                              </CapsuleSelect>
                            </div>
                          )}
                        </div>

                        <div className="pp-auto-flat-switch">
                          <div className="pp-auto-flat-switch-copy">
                            <span className="pp-auto-flat-switch-title">忽略本人账号发起的动态</span>
                            <span className="pp-auto-flat-switch-sub">
                              注：Keyline 自身发出的评论始终自动去重防循环；开启此项将额外忽略你在 GitHub 网页端亲自发的 Issue/评论
                            </span>
                          </div>
                          <Switch
                            checked={ghWatchIgnoreSelf}
                            aria-label="忽略本人账号发起的动态"
                            onChange={(e) => setGhWatchIgnoreSelf(e.target.checked)}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}
            </form>
          </Modal>
        );
      })()}

      <CommandPaletteModal
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        organizations={organizations}
        activeOrgId={activeOrg?.id}
        agents={bundle?.agents ?? []}
        projects={projects}
        matters={matters}
        documents={channelDocs}
        playbooks={agentPlaybooks}
        schedules={bundle?.schedules ?? []}
        tools={bundle?.tools ?? []}
        petOpen={desktopPetVisible}
        onOpenBrowser={() => openEmbeddedBrowser()}
        onOpenCheatsheet={() => setGuideModalTab("shortcuts")}
        onOpenQuickStart={() => {
          updateQuickStartState((prev) => reopenQuickStartGuide(prev));
          setGuideInitialStep("flash_launcher");
          setGuideModalTab("quickstart");
        }}
        onSelectOrg={(orgId) => { void handleSelectOrg(orgId); }}
        onOpenOrgSwitcher={() => setOrgSwitcherOpen(true)}
        onSelectAgent={(agentId) => {
          const target = agentsById.get(agentId);
          if (!target) return;
          setSection("chat");
          setPartnerConfigMode(null);
          void ensureDirectChannel(target)
            .then(() => requestAnimationFrame(() => composerRef.current?.focus()))
            .catch((failure) => setError(errorText(failure)));
        }}
        onSelectProject={(projectId, opts) => openProjectNav(projectId, opts)}
        onSelectMatter={(taskId) => openMatterXray(taskId)}
        onSelectDocument={(doc) => {
          setSection("chat");
          setPartnerConfigMode(null);
          setActiveDocId(doc.id);
          setWorkspaceSidebarTab("files");
          setSidebarDocOpenSeq((n) => n + 1);
          setDocSidebarVisible(true);
        }}
        onRunPlaybook={(playbook) => triggerPlaybook(playbook)}
        onSelectSchedule={() => {
          setTaskWorkbenchView("automations");
          setTasksRailRevealSeq((n) => n + 1);
          setSection("tasks");
        }}
        onRunTool={(tool) => {
          if (tool.projectId && projects.some((p) => p.id === tool.projectId)) {
            openProjectNav(tool.projectId, { openTools: true, toolId: tool.id });
          } else if (section === "tools") {
            setToolsLaunchRequest({ toolId: tool.id, nonce: Date.now() });
          } else {
            setActiveMicroToolId(tool.id);
          }
        }}
        onSelectMessage={(hit) => {
          setSection("chat");
          setPartnerConfigMode(null);
          setXrayMatterId(null);
          const targetAgent = hit.agentId ? agentsById.get(hit.agentId) : undefined;
          if (hit.channelId) {
            setChannelId(hit.channelId);
          } else if (targetAgent) {
            void ensureDirectChannel(targetAgent);
          }
          if (hit.messageId) {
            window.setTimeout(() => {
              const target = document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(hit.messageId)}"]`);
              if (target) {
                chatScroll.unpin();
                target.scrollIntoView({ behavior: "smooth", block: "center" });
              }
            }, 220);
          }
        }}
        onSelectMemory={(hit) => {
          setSection("chat");
          setPartnerConfigMode(null);
          setXrayMatterId(null);
          if (hit.scope.startsWith("agent:")) {
            const targetAgent = agentsById.get(hit.scope.slice(6));
            if (targetAgent) void ensureDirectChannel(targetAgent);
          }
          setWorkspaceSidebarTab("memory");
          setDocSidebarVisible(true);
        }}
        onNewTask={() => openNewTaskModal()}
        onNewProject={() => setProjectModal({ mode: "create" })}
        onNewPartner={() => openCreatePartner()}
        onNewSchedule={() => openNewScheduleModal()}
        onNewPlaybook={() => openSavePlaybookEditor("", "", primaryAgent?.id, "chat")}
        onNewMicroTool={() => openNewMicroToolTask()}
        onNavigate={(nextSection, nextSettingsPage) => {
          setPartnerConfigMode(null);
          if (nextSection === "inbox") {
            setXrayMatterId(null);
            setSelectedTaskId(null);
            setTaskWorkbenchView("my_turn");
            setTasksRailRevealSeq((n) => n + 1);
            setSection("tasks");
            return;
          }
          if (nextSection === "tasks") {
            openTasksNav();
            return;
          }
          if (nextSection === "settings" && nextSettingsPage) {
            setSettingsPage(nextSettingsPage);
          }
          setSection(nextSection);
        }}
        onTogglePet={() => { void handleToggleDesktopPet(); }}
      />

      <MicroToolRunnerModal
        tool={activeMicroToolId ? (bundle?.tools ?? []).find((t) => t.id === activeMicroToolId) ?? null : null}
        onClose={() => setActiveMicroToolId(null)}
        onChanged={() => { void loadBundle(); }}
        onOpenTool={(nextToolId, initialInput) => {
          void openPinnedToolWindow({ toolId: nextToolId, initialInput });
        }}
        onOpenLink={openExternalLink}
      />

      <PlaybookEditorModal
        open={Boolean(playbookEditorDraft)}
        initial={playbookEditorDraft}
        agents={bundle?.agents ?? []}
        projects={projects}
        onClose={() => setPlaybookEditorDraft(null)}
        onSaved={(saved) => {
          void loadBundle();
          const proj = saved.projectId ? projects.find((p) => p.id === saved.projectId) : undefined;
          showDotWhisper(
            proj
              ? `项目指令已保存到「${proj.name} · 工具箱」`
              : "快捷指令已保存，在对话 / 与闪派中均可调用",
          );
        }}
        onDeleted={() => { void loadBundle(); }}
      />

      <PlaybookRunParamsModal
        playbook={pendingPlaybookRun?.playbook ?? null}
        trailingBody={pendingPlaybookRun?.trailingBody ?? ""}
        onCancel={() => setPendingPlaybookRun(null)}
        onRun={(renderedText, mode, pb) => {
          setPendingPlaybookRun(null);
          void runRenderedPlaybook(renderedText, mode, pb);
        }}
      />

      <QuickCreatePartnerModal
        open={modal === "create-partner"}
        providers={bundle?.providers ?? []}
        isFirstPartner={activeAgents.length === 0}
        onClose={() => setModal(null)}
        onOpenDetailedConfig={(initialDraft, initialProviderId) => {
          setSection("chat");
          setPartnerConfigMode({ mode: "create", initialDraft, initialProviderId });
        }}
        onSaveAgent={handleSavePartner}
        onCreated={(saved) => {
          setSection("chat");
          setPartnerConfigMode(null);
          void ensureDirectChannel(saved);
        }}
      />

      <QuickStartGuideModal
        open={guideModalTab !== null}
        activeTab={guideModalTab ?? "quickstart"}
        onTabChange={setGuideModalTab}
        initialStep={guideInitialStep}
        state={quickStartState}
        onClose={() => setGuideModalTab(null)}
        onOpenShortcutSettings={() => {
          setSettingsPage("shortcuts");
          setSection("settings");
        }}
        onOpenContextSettings={() => {
          setSettingsPage("context");
          setSection("settings");
        }}
      />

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

      <ProjectEditorModal
        open={Boolean(projectModal)}
        project={projectModal?.mode === "edit" ? projectModal.project : null}
        agents={bundle?.agents ?? []}
        existingProjectColors={(bundle?.projects ?? []).filter((p) => !p.archived).map((p) => p.color)}
        onClose={() => setProjectModal(null)}
        onSave={handleSaveProject}
        onOpenWiki={(proj) => openProjectNav(proj.id, { openWiki: true, wikiPath: "AGENTS.md" })}
        onBootstrapProject={handleBootstrapProject}
        onToggleArchived={handleToggleProjectArchived}
        onDelete={handleDeleteProject}
      />

      {pendingExternalSend && (
        <Modal
          open
          className="agent-form-modal pp-ext-send-modal"
          title={`发送到${pendingExternalSend.platformLabel}`}
          description={`将以机器人「${pendingExternalSend.botLabel}」的身份发送到「${pendingExternalSend.chatTitle}」（不会显示为你个人账号发言）。`}
          onCancel={() => {
            if (!sendingExternalMessage) {
              setPendingExternalSend(null);
              setExternalSendError("");
            }
          }}
          actions={(
            <>
              <Button
                variant="text"
                disabled={sendingExternalMessage}
                onClick={() => {
                  setPendingExternalSend(null);
                  setExternalSendError("");
                }}
              >
                取消
              </Button>
              <Button
                variant="filled"
                className="agent-modal-primary"
                disabled={sendingExternalMessage || !pendingExternalSend.text.trim()}
                onClick={() => { void handleConfirmExternalSend(); }}
              >
                {sendingExternalMessage ? "发送中…" : `确认发送到${pendingExternalSend.platformLabel}`}
              </Button>
            </>
          )}
        >
          <div className="agent-modal-form">
            <div className="agent-modal-field">
              <label htmlFor="pp-ext-send-text">发送内容（可在发送前微调）</label>
              <textarea
                id="pp-ext-send-text"
                className="keyline-input agent-modal-textarea pp-ext-send-textarea"
                rows={7}
                autoFocus
                disabled={sendingExternalMessage}
                value={pendingExternalSend.text}
                onChange={(e) => {
                  const next = e.target.value;
                  setPendingExternalSend((prev) => (prev ? { ...prev, text: next } : prev));
                }}
              />
            </div>
            {externalSendError && (
              <div className="pp-cwd-error" role="alert">{externalSendError}</div>
            )}
          </div>
        </Modal>
      )}

      <RuntimeInstallModal
        onRequestLogin={(entry) => {
          setPendingRuntimeLoginRequest({ preset: entry.preset, nonce: Date.now() });
          setSettingsPage("runtimes");
          setSection("settings");
        }}
      />

      <WaitMatterModal
        open={Boolean(waitModalMatter)}
        matter={waitModalMatter}
        allMatters={matters}
        busy={waitModalBusy}
        onCancel={() => {
          if (!waitModalBusy) setWaitModalMatter(null);
        }}
        onConfirm={async (waitingMeta) => {
          if (!waitModalMatter || waitModalBusy) return;
          setWaitModalBusy(true);
          try {
            await handleSetMatterDisposition(waitModalMatter.task.id, "waiting", waitingMeta);
            setWaitModalMatter(null);
          } finally {
            setWaitModalBusy(false);
          }
        }}
      />

      {pendingDeleteMatter && (
        <ConfirmModal
          open
          destructive
          title="删除任务"
          busy={deletingMatter}
          confirmLabel={deletingMatter ? "删除中…" : "确认删除"}
          onCancel={() => { if (!deletingMatter) setPendingDeleteMatter(null); }}
          onConfirm={() => { void handleConfirmDeleteMatter(); }}
        >
          <div className="pp-confirm-modal-body">
            <p className="pp-confirm-modal-title">
              确定要删除任务「{pendingDeleteMatter.task.title}」吗？
            </p>
            <p className="pp-confirm-modal-desc">
              {isActiveMatterPhase(pendingDeleteMatter.matterPhase)
                ? "该任务正在进行中，删除将自动停止运行，并一并移除关联子任务、审批记录与任务内文档。此操作不可恢复。"
                : "关联的子任务、审批记录与任务内文档将一并移除，不会删除你本机外部目录中的文件。此操作不可恢复。"}
            </p>
          </div>
        </ConfirmModal>
      )}
      {taskProjectDrag.dragState && typeof document !== "undefined" && (() => {
        const { title, currentProjectId, clientX, clientY, hoverProjectId } = taskProjectDrag.dragState;
        const hoverProject = hoverProjectId ? activeProjects.find((p) => p.id === hoverProjectId) : undefined;
        const isAlreadyInProject = Boolean(hoverProject && isSameTaskProject(currentProjectId, hoverProject.id));
        return createPortal(
          <div
            className="pp-task-drag-ghost"
            data-has-target={Boolean(hoverProject && !isAlreadyInProject) || undefined}
            style={{
              transform: `translate3d(${Math.round(clientX + 14)}px, ${Math.round(clientY + 12)}px, 0)`,
            }}
            aria-hidden="true"
          >
            <span className="pp-task-drag-ghost-title">{title}</span>
            {hoverProject && (
              <span
                className="pp-task-drag-ghost-target"
                data-same={isAlreadyInProject || undefined}
              >
                <span
                  className="pp-project-dot-xs"
                  style={{ background: hoverProject.color }}
                />
                <span>{isAlreadyInProject ? `已在 ${hoverProject.name}` : `移入 ${hoverProject.name}`}</span>
              </span>
            )}
          </div>,
          document.body,
        );
      })()}
    </div>
    </KeylineMarkdownWorkspaceProvider>
  );
}
