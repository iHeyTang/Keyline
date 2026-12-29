import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type {
  ActiveAsyncCommandSummary,
  ActiveAsyncSubagentSummary,
  ActiveWakeupWatchSummary,
  AgentProfile,
  ApprovalRequest,
  Channel,
  ConversationMessage,
  MatterDocument,
  MatterSummary,
  QuickAction,
  Run,
  RuntimeProviderRecord,
  Snapshot,
  TaskProject,
  WorkspaceFileEntry,
} from "../../packages/agent/protocol.ts";
import {
  applyPlaybookVariables,
  BUILTIN_SLASH_COMMANDS,
  composeComposerPrompt,
  extractPlaybookVariables,
  parseLeadingSlashInput,
  SUGGESTED_SLASH_COMMANDS,
  type ComposerDocumentItem,
  type ComposerSkillItem,
  type ComposerSlashCommand,
} from "../../packages/agent/composer-commands.ts";
import { Button, Modal, Tooltip } from "../../packages/ui/index.js";
import {
  selectChannelPendingApprovals,
  type ApprovalResolveExtra,
  type ApprovalResolveOutcome,
} from "../shared/approval-presentation.ts";
import { useI18n } from "../shared/i18n";
import { applyPrefillFocusToComposer } from "../shared/composer-prefill";
import { prependDraftQuotesToText } from "../shared/conversation-selection-quote";
import { buildDirectChatResumePrompt } from "../shared/runtime-recovery";
import type { AsyncCommandInspectSnapshot } from "../shared/async-command-presentation";
import type { AsyncSubagentInspectSnapshot } from "../shared/async-subagent-presentation";
import type { WakeupWatchCheckNowResponse } from "../shared/wakeup-watch-presentation";
import { ActiveAsyncCommandDock } from "./ActiveAsyncCommandDock";
import { ActiveAsyncSubagentDock } from "./ActiveAsyncSubagentDock";
import { ActiveWakeupWatchDock } from "./ActiveWakeupWatchDock";
import {
  AgentArtifactPreview,
  ToolImagePreview,
  type AgentArtifactFile,
} from "./AgentArtifactPreview";
import { IsolatedAgentComposer, useIsolatedAgentDraft } from "./AgentComposer";
import { MatterReplyInteractionProvider } from "./AgentSnippetCard";
import { CapabilityDock, useCapabilityWorkspace } from "./CapabilityWorkspace";
import { ChatTurnRow } from "./ChatTurnRow";
import { ComposerApprovalDock } from "./ComposerApprovalDock";
import { ConversationSelectionQuoteBar } from "./ConversationSelectionQuoteBar";
import {
  SidebarExtensionGlyph,
  type ConversationSidebarExtension,
} from "./ConversationSidebar";
import { formatRelativeDay } from "./DocumentSidebar";
import type { CliLogEntry } from "./PaperclipViews";
import { addAgentDraftQuote, emptyAgentDraft, type AgentDraft } from "./agent-draft";
import type { ToolImageTarget } from "./agent-image";
import type { WorkbenchSource } from "./workbench-context";
import { encodeDraftAttachments } from "./workspace-window-helpers";
import "./styles/task-side-chat.css";

export interface TaskSideChatNewTaskPrefill {
  agentId?: string;
  text?: string;
  title?: string;
  projectId?: string;
  sourceMatterId?: string;
}

export interface UseTaskSideChatExtensionOptions {
  enabled: boolean;
  matterId?: string;
  matterTitle?: string;
  matterOrgId?: string;
  matterProjectId?: string | null;
  matterProjectName?: string;
  matterWorkspacePath?: string | null;
  ownerAgentId?: string;
  agents: readonly AgentProfile[];
  agentsById: ReadonlyMap<string, AgentProfile>;
  runtimeProviders?: readonly RuntimeProviderRecord[];
  projects?: readonly TaskProject[];
  playbooks?: readonly QuickAction[];
  availableSkills?: readonly ComposerSkillItem[];
  mentionDocuments?: readonly ComposerDocumentItem[];
  approvals?: readonly ApprovalRequest[];
  logsByRun?: Record<string, CliLogEntry[]>;
  focusedApprovalId?: string | null;
  onConsumeFocusedApproval?: () => void;
  onLoadLogs?: (runId: string) => void;
  onOpenLink: (url: string) => void;
  onOpenBrowserTab?: (tabId?: string | null) => void;
  onResolveApproval: (
    id: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
    extra?: ApprovalResolveExtra,
  ) => Promise<ApprovalResolveOutcome | void> | void;
  onCancelAsyncCommand?: (jobId: string) => Promise<void> | void;
  onFetchAsyncCommandStatus?: (jobId: string) => Promise<AsyncCommandInspectSnapshot | null>;
  onCancelAsyncSubagent?: (jobId: string) => Promise<void> | void;
  onFetchAsyncSubagentStatus?: (jobId: string) => Promise<AsyncSubagentInspectSnapshot | null>;
  onCancelWakeupWatch?: (watchId: string, triggerId?: string) => Promise<void> | void;
  onCheckWakeupWatchNow?: (watchId: string, triggerId?: string) => Promise<WakeupWatchCheckNowResponse | null>;
  onTriggerWakeupWatchNow?: (watchId: string) => Promise<void> | void;
  onBindSideChatTab?: (tabId: string, channelId: string | null, title?: string) => void;
  onReferenceToMainTask: (text: string) => void;
  onQuoteSelectionToMainTask?: (quote: { text: string; sourceLabel?: string; includeSourceInPrompt?: boolean }) => void;
  onCreateNewTask?: (prefill: TaskSideChatNewTaskPrefill) => void;
}

interface SideChatTabRuntimeMeta {
  channelId: string | null;
  title: string | null;
  agentId: string | null;
  isRunning: boolean;
  pendingApprovalCount: number;
  lastReplyText: string | null;
}

interface SideChatTabActionHandle {
  startFresh: () => void;
  resetSession: () => void;
  archiveChannel: (targetId: string) => void;
}

const EMPTY_RUN_MESSAGES: Snapshot["messages"] = [];
const EMPTY_RUN_MATTERS: readonly MatterSummary[] = [];
const EMPTY_RUN_DOCS: readonly MatterDocument[] = [];
const EMPTY_SENT_EXTERNAL: Record<string, boolean> = {};
const SIDECHAT_SLASH_COMMANDS: readonly ComposerSlashCommand[] = SUGGESTED_SLASH_COMMANDS.filter(
  (cmd) => cmd.kind === "mode" || cmd.id === "new",
);

function deriveSideChatTitleLocal(rawText: string, fallback: string): string {
  const cleaned = rawText
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^#+\s*/, "")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 36 ? `${cleaned.slice(0, 35)}…` : cleaned;
}

function errorText(failure: unknown, fallback: string): string {
  const msg = typeof failure === "string"
    ? failure
    : failure instanceof Error
      ? failure.message
      : "";
  return msg.trim() || fallback;
}

function formatSideChatSourceLabel(title: string | null | undefined, baseLabel: string): string {
  const cleanTitle = title?.trim();
  if (
    !cleanTitle
    || cleanTitle === "侧边聊天"
    || cleanTitle === "Side Chat"
    || cleanTitle === baseLabel
  ) {
    return baseLabel;
  }
  return `${baseLabel} · ${cleanTitle}`;
}

function formatReferenceQuote(sourceLabel: string, text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const clipped = trimmed.length > 1800 ? `${trimmed.slice(0, 1800).trimEnd()}\n…` : trimmed;
  const quoted = clipped
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `【${sourceLabel}】\n${quoted}\n\n`;
}

function sideChatDraftKey(matterId: string, channelId: string | null, tabKey: string): string {
  return channelId ? `sidechat:${channelId}` : `sidechat:draft:${matterId}:${tabKey}`;
}

function HistoryClockGlyph() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 4.8v3.4l2.2 1.3" />
    </svg>
  );
}

function NewSideChatGlyph() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12.5 9.2v3a1.3 1.3 0 0 1-1.3 1.3H3.8a1.3 1.3 0 0 1-1.3-1.3V4.8a1.3 1.3 0 0 1 1.3-1.3h3" />
      <path d="M11.6 2.7a1.25 1.25 0 0 1 1.77 1.77L8.1 9.74l-2.35.58.58-2.35 5.27-5.27Z" />
    </svg>
  );
}

interface SideChatHeaderActionsProps {
  tabKey: string;
  open: boolean;
  active: boolean;
  usesExternalHeader: boolean;
  boundChannelId: string | null;
  channels: readonly Channel[];
  workspaceApprovals?: readonly ApprovalRequest[];
  historyOpen: boolean;
  onHistoryOpenChange: (open: boolean) => void;
  onRefreshChannels: () => void;
  onSelectChannel: (channel: Channel) => void;
  onStartFresh: () => void;
  onArchiveChannel: (channelId: string) => void;
}

function SideChatHeaderActions({
  tabKey,
  open,
  active,
  usesExternalHeader,
  boundChannelId,
  channels,
  workspaceApprovals,
  historyOpen,
  onHistoryOpenChange,
  onRefreshChannels,
  onSelectChannel,
  onStartFresh,
  onArchiveChannel,
}: SideChatHeaderActionsProps) {
  const { tr } = useI18n();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{
    top: number;
    left: number;
    width: number;
    maxHeight: number;
  }>({
    top: 48,
    left: 12,
    width: 272,
    maxHeight: 320,
  });

  const prevTabKeyRef = useRef(tabKey);
  useEffect(() => {
    if (prevTabKeyRef.current !== tabKey) {
      prevTabKeyRef.current = tabKey;
      if (historyOpen) onHistoryOpenChange(false);
    }
  }, [tabKey, historyOpen, onHistoryOpenChange]);

  useEffect(() => {
    if ((!open || !active) && historyOpen) {
      onHistoryOpenChange(false);
    }
  }, [open, active, historyOpen, onHistoryOpenChange]);

  const updatePosition = useCallback(() => {
    const anchor = triggerRef.current;
    if (!anchor || typeof window === "undefined") return;
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(272, Math.max(220, window.innerWidth - 24));
    const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12));
    const top = Math.min(rect.bottom + 6, Math.max(12, window.innerHeight - 180));
    const maxHeight = Math.max(160, Math.min(340, window.innerHeight - top - 16));
    setPosition({ top, left, width, maxHeight });
  }, []);

  useLayoutEffect(() => {
    if (!historyOpen) return;
    updatePosition();
  }, [historyOpen, updatePosition]);

  useEffect(() => {
    if (!historyOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      onHistoryOpenChange(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onHistoryOpenChange(false);
        triggerRef.current?.focus();
      }
    };
    const handleResize = () => updatePosition();
    const handleBlur = () => onHistoryOpenChange(false);

    document.addEventListener("mousedown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleResize);
    window.addEventListener("blur", handleBlur);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("blur", handleBlur);
    };
  }, [historyOpen, onHistoryOpenChange, updatePosition]);

  const btnClass = usesExternalHeader ? "pp-topbar-icon-btn" : "pp-ws-icon-btn";
  const historyLabel = tr("本任务的侧边聊天历史", "Side chat history for this task");

  return (
    <>
      {boundChannelId && (
        <Tooltip content={tr("开启新的侧边聊天", "Start a new side chat")} placement="down" renderAnchor={(props) => (
          <button
            {...props}
            type="button"
            className={btnClass}
            aria-label={tr("开启新的侧边聊天", "Start a new side chat")}
            onClick={() => {
              onHistoryOpenChange(false);
              onStartFresh();
            }}
          >
            <NewSideChatGlyph />
          </button>
        )} />
      )}

      <Tooltip content={historyLabel} placement="down" renderAnchor={(props) => (
        <button
          {...props}
          ref={triggerRef}
          type="button"
          className={btnClass}
          data-has-count={channels.length > 0 ? "true" : undefined}
          data-active={historyOpen || undefined}
          aria-label={historyLabel}
          aria-haspopup="menu"
          aria-expanded={historyOpen}
          onClick={() => {
            if (!historyOpen) onRefreshChannels();
            onHistoryOpenChange(!historyOpen);
          }}
        >
          <HistoryClockGlyph />
          {channels.length > 0 && <span className="pp-topbar-icon-count">{channels.length}</span>}
        </button>
      )} />

      {historyOpen && typeof document !== "undefined" && createPortal(
        <div
          ref={popoverRef}
          className="pp-sidechat-popover pp-sidechat-popover-portal"
          role="menu"
          aria-label={tr("本任务侧边聊天", "Task side chats")}
          style={{
            top: position.top,
            left: position.left,
            width: position.width,
            maxHeight: position.maxHeight,
          }}
        >
          <div className="pp-sidechat-popover-head">
            <span>{tr("本任务侧边聊天", "Task side chats")}</span>
            <button
              type="button"
              className="pp-sidechat-popover-new"
              onClick={() => {
                onHistoryOpenChange(false);
                onStartFresh();
              }}
            >
              + {tr("新对话", "New")}
            </button>
          </div>
          {channels.length === 0 ? (
            <div className="pp-sidechat-popover-empty">
              {tr("暂无历史记录，发一条消息即可开始。", "No history yet. Send a message to start.")}
            </div>
          ) : (
            <div className="pp-sidechat-popover-list">
              {channels.map((ch) => {
                const isCurrent = ch.id === boundChannelId;
                const chPending = workspaceApprovals
                  ? selectChannelPendingApprovals(workspaceApprovals, ch.id).length
                  : 0;
                return (
                  <div
                    key={ch.id}
                    className="pp-sidechat-history-row"
                    data-active={isCurrent || undefined}
                  >
                    <button
                      type="button"
                      className="pp-sidechat-history-main"
                      onClick={() => {
                        onHistoryOpenChange(false);
                        onSelectChannel(ch);
                      }}
                    >
                      <span className="pp-sidechat-history-icon" aria-hidden="true">
                        <SidebarExtensionGlyph kind="sidechat" size={13} />
                      </span>
                      <span className="pp-sidechat-popover-copy">
                        <strong>{ch.title}</strong>
                        <small>
                          {[
                            chPending > 0 ? tr("{count} 待确认", "{count} pending", { count: chPending }) : "",
                            formatRelativeDay(ch.lastActivityAt),
                          ].filter(Boolean).join(" · ")}
                        </small>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="pp-sidechat-history-del"
                      aria-label={tr("归档 {title}", "Archive {title}", { title: ch.title })}
                      title={tr("移除", "Archive")}
                      onClick={() => { onArchiveChannel(ch.id); }}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}

interface TaskSideChatTabPaneProps {
  tabKey: string;
  open: boolean;
  active: boolean;
  boundChannelId: string | null;
  matterId: string;
  matterTitle?: string;
  matterOrgId?: string;
  matterProjectId?: string | null;
  matterProjectName?: string;
  matterWorkspacePath?: string | null;
  ownerAgentId?: string;
  activeAgents: readonly AgentProfile[];
  agentsById: Map<string, AgentProfile>;
  providersById: ReadonlyMap<string, RuntimeProviderRecord>;
  projects: readonly TaskProject[];
  playbooks: readonly QuickAction[];
  availableSkills: readonly ComposerSkillItem[];
  mentionDocuments: readonly ComposerDocumentItem[];
  workspaceApprovals?: readonly ApprovalRequest[];
  logsByRun: Record<string, CliLogEntry[]>;
  focusedApprovalId?: string | null;
  onConsumeFocusedApproval?: () => void;
  onLoadLogs?: (runId: string) => void;
  channels: readonly Channel[];
  onUpsertChannel: (channel: Channel) => void;
  onRemoveChannel: (channelId: string) => void;
  onBindChannel: (channelId: string | null, title?: string) => void;
  onReportMeta: (tabKey: string, meta: SideChatTabRuntimeMeta | null) => void;
  onRegisterHandle: (tabKey: string, handle: SideChatTabActionHandle | null) => void;
  onOpenLink: (url: string) => void;
  onOpenBrowserTab?: (tabId?: string | null) => void;
  onResolveApproval: UseTaskSideChatExtensionOptions["onResolveApproval"];
  onCancelAsyncCommand?: UseTaskSideChatExtensionOptions["onCancelAsyncCommand"];
  onFetchAsyncCommandStatus?: UseTaskSideChatExtensionOptions["onFetchAsyncCommandStatus"];
  onCancelAsyncSubagent?: UseTaskSideChatExtensionOptions["onCancelAsyncSubagent"];
  onFetchAsyncSubagentStatus?: UseTaskSideChatExtensionOptions["onFetchAsyncSubagentStatus"];
  onCancelWakeupWatch?: UseTaskSideChatExtensionOptions["onCancelWakeupWatch"];
  onCheckWakeupWatchNow?: UseTaskSideChatExtensionOptions["onCheckWakeupWatchNow"];
  onTriggerWakeupWatchNow?: UseTaskSideChatExtensionOptions["onTriggerWakeupWatchNow"];
  onReferenceToMainTask: (text: string) => void;
  onQuoteSelectionToMainTask?: (quote: { text: string; sourceLabel?: string; includeSourceInPrompt?: boolean }) => void;
  onCreateNewTask?: (prefill: TaskSideChatNewTaskPrefill) => void;
  pendingQuote?: { id: string; text: string; sourceLabel?: string } | null;
  onConsumePendingQuote?: (id: string) => void;
}

function TaskSideChatTabPane({
  tabKey,
  open,
  active,
  boundChannelId,
  matterId,
  matterTitle,
  matterOrgId,
  matterProjectId,
  matterProjectName,
  matterWorkspacePath,
  ownerAgentId,
  activeAgents,
  agentsById,
  providersById,
  projects,
  playbooks,
  availableSkills,
  mentionDocuments,
  workspaceApprovals,
  logsByRun,
  focusedApprovalId,
  onConsumeFocusedApproval,
  onLoadLogs,
  channels,
  onUpsertChannel,
  onRemoveChannel,
  onBindChannel,
  onReportMeta,
  onRegisterHandle,
  onOpenLink,
  onOpenBrowserTab,
  onResolveApproval,
  onCancelAsyncCommand,
  onFetchAsyncCommandStatus,
  onCancelAsyncSubagent,
  onFetchAsyncSubagentStatus,
  onCancelWakeupWatch,
  onCheckWakeupWatchNow,
  onTriggerWakeupWatchNow,
  onReferenceToMainTask,
  onQuoteSelectionToMainTask,
  onCreateNewTask,
  pendingQuote,
  onConsumePendingQuote,
}: TaskSideChatTabPaneProps) {
  const { tr } = useI18n();

  const boundChannel = useMemo(
    () => (boundChannelId ? channels.find((ch) => ch.id === boundChannelId) ?? null : null),
    [boundChannelId, channels],
  );

  const defaultAgentId = useMemo(() => {
    if (boundChannel?.primaryAgentId && agentsById.has(boundChannel.primaryAgentId)) {
      return boundChannel.primaryAgentId;
    }
    if (ownerAgentId && agentsById.has(ownerAgentId)) {
      return ownerAgentId;
    }
    return activeAgents[0]?.id ?? "";
  }, [boundChannel?.primaryAgentId, ownerAgentId, agentsById, activeAgents]);

  const [selectedAgentId, setSelectedAgentId] = useState<string>(defaultAgentId);
  useEffect(() => {
    if (boundChannel?.primaryAgentId && agentsById.has(boundChannel.primaryAgentId)) {
      setSelectedAgentId(boundChannel.primaryAgentId);
    } else if (!selectedAgentId || !agentsById.has(selectedAgentId)) {
      setSelectedAgentId(defaultAgentId);
    }
  }, [boundChannel?.primaryAgentId, defaultAgentId, selectedAgentId, agentsById]);

  const selectedAgent = useMemo(
    () => (selectedAgentId ? agentsById.get(selectedAgentId) : undefined) ?? activeAgents[0],
    [selectedAgentId, agentsById, activeAgents],
  );

  const draftPersistenceKey = useMemo(
    () => sideChatDraftKey(matterId, boundChannelId, tabKey),
    [matterId, boundChannelId, tabKey],
  );
  const {
    store: composerDraftStore,
    updateDraft: setComposerDraft,
  } = useIsolatedAgentDraft(undefined, undefined, draftPersistenceKey);

  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [olderHistory, setOlderHistory] = useState<{
    channelId: string;
    runs: Run[];
    messages: ConversationMessage[];
    hasEarlier: boolean;
  } | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [rpcApprovals, setRpcApprovals] = useState<ApprovalRequest[]>([]);
  const [localLogsByRun, setLocalLogsByRun] = useState<Record<string, CliLogEntry[]>>({});
  const [loadingSnapshot, setLoadingSnapshot] = useState(false);
  const [streamingDeltas, setStreamingDeltas] = useState<Record<string, { assistantId: string; text: string }>>({});
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [previewArtifact, setPreviewArtifact] = useState<AgentArtifactFile | null>(null);
  const [previewToolImage, setPreviewToolImage] = useState<ToolImageTarget | null>(null);

  const streamRef = useRef<HTMLDivElement | null>(null);
  const [streamEl, setStreamEl] = useState<HTMLDivElement | null>(null);
  const setStreamNode = useCallback((node: HTMLDivElement | null) => {
    streamRef.current = node;
    setStreamEl(node);
  }, []);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const activeChannelIdRef = useRef<string | null>(boundChannelId);
  activeChannelIdRef.current = boundChannelId;

  const sideChatCapabilities = useCapabilityWorkspace(
    open && isTauri() && Boolean(boundChannelId),
    {
      agentId: selectedAgent?.id,
      channelId: boundChannelId ?? undefined,
    },
  );

  const loadApprovals = useCallback(async (targetChannelId: string) => {
    if (!targetChannelId) return;
    try {
      const list = await invoke<ApprovalRequest[]>("agent_workspace_rpc", {
        method: "approvals_list",
        args: { channelId: targetChannelId, status: "pending" },
      });
      if (activeChannelIdRef.current !== targetChannelId) return;
      setRpcApprovals(Array.isArray(list) ? list.filter((ap) => ap.status === "pending") : []);
    } catch { /* non-fatal */ }
  }, []);

  const loadSnapshot = useCallback(async (targetChannelId: string, silent = false) => {
    if (!targetChannelId) return;
    if (!silent) setLoadingSnapshot(true);
    try {
      const [snap] = await Promise.all([
        invoke<Snapshot>("agent_snapshot", { channelId: targetChannelId }),
        loadApprovals(targetChannelId),
      ]);
      if (activeChannelIdRef.current !== targetChannelId) return;
      setSnapshot(snap);
    } catch (failure) {
      if (activeChannelIdRef.current !== targetChannelId) return;
      setError(errorText(failure, tr("无法加载侧边聊天记录。", "Failed to load side chat history.")));
    } finally {
      if (activeChannelIdRef.current === targetChannelId && !silent) {
        setLoadingSnapshot(false);
      }
    }
  }, [loadApprovals, tr]);

  useEffect(() => {
    setError("");
    setStreamingDeltas({});
    setOlderHistory(null);
    if (!boundChannelId) {
      setSnapshot(null);
      setRpcApprovals([]);
      setLoadingSnapshot(false);
      return;
    }
    void loadSnapshot(boundChannelId);
  }, [boundChannelId, loadSnapshot]);

  // Live streaming & run updates scoped strictly to this side-chat channel
  useEffect(() => {
    if (!boundChannelId) return;
    let mounted = true;
    const unlistenPromises = Promise.all([
      listen<{ channelId?: string; runId: string; assistantId: string; text: string }>("agent-delta", ({ payload }) => {
        if (!mounted || !payload || payload.channelId !== boundChannelId) return;
        setStreamingDeltas((prev) => {
          const cur = prev[payload.runId];
          if (cur && cur.assistantId === payload.assistantId && cur.text === payload.text) return prev;
          return { ...prev, [payload.runId]: { assistantId: payload.assistantId, text: payload.text } };
        });
      }),
      listen<Snapshot>("agent-event", ({ payload }) => {
        if (!mounted || !payload || payload.channelId !== boundChannelId) return;
        setSnapshot(payload);
        void loadApprovals(boundChannelId);
        setStreamingDeltas((prev) => {
          const runningIds = new Set(payload.runs.filter((r) => r.status === "running").map((r) => r.id));
          let changed = false;
          const next: Record<string, { assistantId: string; text: string }> = {};
          for (const [rid, entry] of Object.entries(prev)) {
            if (runningIds.has(rid)) next[rid] = entry;
            else changed = true;
          }
          return changed ? next : prev;
        });
      }),
    ]);
    return () => {
      mounted = false;
      void unlistenPromises.then((fns) => fns.forEach((fn) => fn()));
    };
  }, [boundChannelId, loadApprovals]);

  const pendingApprovals = useMemo(() => {
    if (!boundChannelId) return [];
    if (workspaceApprovals !== undefined) {
      return selectChannelPendingApprovals(workspaceApprovals, boundChannelId);
    }
    return selectChannelPendingApprovals(rpcApprovals, boundChannelId);
  }, [boundChannelId, workspaceApprovals, rpcApprovals]);

  const { runs, messages, hasEarlier } = useMemo(() => {
    const snapRuns = snapshot?.runs ?? [];
    const snapMsgs = snapshot?.messages ?? [];
    if (!olderHistory || olderHistory.channelId !== boundChannelId) {
      return {
        runs: snapRuns,
        messages: snapMsgs,
        hasEarlier: Boolean(snapshot?.hasEarlier),
      };
    }
    const seenRunIds = new Set<string>();
    const mergedRuns: Run[] = [];
    for (const r of [...olderHistory.runs, ...snapRuns]) {
      if (seenRunIds.has(r.id)) continue;
      seenRunIds.add(r.id);
      mergedRuns.push(r);
    }
    const seenMsgIds = new Set<string>();
    const mergedMsgs: ConversationMessage[] = [];
    for (const m of [...olderHistory.messages, ...snapMsgs]) {
      if (seenMsgIds.has(m.id)) continue;
      seenMsgIds.add(m.id);
      mergedMsgs.push(m);
    }
    return {
      runs: mergedRuns,
      messages: mergedMsgs,
      hasEarlier: olderHistory.hasEarlier,
    };
  }, [snapshot, olderHistory, boundChannelId]);

  const orderedRuns = useMemo(
    () => [...runs].sort((a, b) => a.createdAt - b.createdAt),
    [runs],
  );

  const messagesByRun = useMemo(() => {
    const map = new Map<string, ConversationMessage[]>();
    for (const msg of messages) {
      if (!msg.runId) continue;
      const list = map.get(msg.runId);
      if (list) list.push(msg);
      else map.set(msg.runId, [msg]);
    }
    for (const run of orderedRuns) {
      const delta = streamingDeltas[run.id];
      const existing = map.get(run.id) ?? [];
      if (!delta) {
        if (existing.length > 1) existing.sort((a, b) => a.createdAt - b.createdAt);
        continue;
      }
      const next = [...existing].sort((a, b) => a.createdAt - b.createdAt);
      let idx = delta.assistantId ? next.findIndex((m) => m.id === delta.assistantId) : -1;
      if (idx < 0) {
        for (let i = next.length - 1; i >= 0; i -= 1) {
          if (next[i]!.role === "assistant") {
            idx = i;
            break;
          }
        }
      }
      if (idx >= 0) {
        if (delta.text.length >= next[idx]!.text.length) {
          next[idx] = { ...next[idx]!, text: delta.text };
        }
      } else if (delta.text) {
        next.push({
          id: delta.assistantId || `delta:${run.id}`,
          runId: run.id,
          role: "assistant",
          text: delta.text,
          attachments: [],
          createdAt: run.createdAt,
          ...(boundChannelId ? { channelId: boundChannelId } : {}),
          senderType: "agent",
          ...(run.agentId ? { senderAgentId: run.agentId } : {}),
        });
      }
      map.set(run.id, next);
    }
    return map;
  }, [messages, orderedRuns, streamingDeltas, boundChannelId]);

  const runningRun = useMemo<Run | undefined>(
    () => orderedRuns.find((r) => r.status === "running"),
    [orderedRuns],
  );

  const activeAsyncCommands = useMemo<ActiveAsyncCommandSummary[]>(
    () => (boundChannelId ? (snapshot?.activeAsyncCommands ?? []).filter((c) => !c.rootTaskId && c.channelId === boundChannelId) : []),
    [boundChannelId, snapshot?.activeAsyncCommands],
  );

  const activeAsyncSubagents = useMemo<ActiveAsyncSubagentSummary[]>(
    () => (boundChannelId ? (snapshot?.activeAsyncSubagents ?? []).filter((s) => !s.rootTaskId && s.channelId === boundChannelId) : []),
    [boundChannelId, snapshot?.activeAsyncSubagents],
  );

  const activeWakeupWatches = useMemo<ActiveWakeupWatchSummary[]>(
    () => (boundChannelId
      ? (snapshot?.activeWakeupWatches ?? []).filter((w) => w.status === "active" && !w.rootTaskId && w.channelId === boundChannelId)
      : []),
    [boundChannelId, snapshot?.activeWakeupWatches],
  );

  const secretGuidanceIdsByRun = useMemo(() => {
    const byRun = new Map<string, Set<string>>();
    for (const ap of pendingApprovals) {
      if (ap.actionKind !== "secret_input") continue;
      const msgId = typeof ap.detail?.guidanceMessageId === "string" && ap.detail.guidanceMessageId.trim()
        ? ap.detail.guidanceMessageId.trim()
        : undefined;
      if (msgId && ap.runId) {
        const set = byRun.get(ap.runId) ?? new Set<string>();
        set.add(msgId);
        byRun.set(ap.runId, set);
      }
    }
    return byRun;
  }, [pendingApprovals]);

  const lastCompletedReply = useMemo(() => {
    for (let i = orderedRuns.length - 1; i >= 0; i -= 1) {
      const r = orderedRuns[i]!;
      if (r.status !== "completed") continue;
      const rMsgs = messagesByRun.get(r.id) ?? EMPTY_RUN_MESSAGES;
      for (let j = rMsgs.length - 1; j >= 0; j -= 1) {
        const m = rMsgs[j]!;
        if (m.role === "assistant" && m.text.trim()) return m.text.trim();
      }
    }
    return null;
  }, [orderedRuns, messagesByRun]);

  // Report per-tab metadata to extension for tab label, icon slot, and status dot
  useEffect(() => {
    onReportMeta(tabKey, {
      channelId: boundChannelId,
      title: boundChannel?.title ?? null,
      agentId: selectedAgent?.id ?? null,
      isRunning: Boolean(
        runningRun
        || sending
        || activeAsyncCommands.some((c) => c.wakeOnComplete)
        || activeAsyncSubagents.some((s) => s.wakeOnComplete)
      ),
      pendingApprovalCount: pendingApprovals.length,
      lastReplyText: lastCompletedReply,
    });
  }, [
    tabKey,
    onReportMeta,
    boundChannelId,
    boundChannel?.title,
    selectedAgent?.id,
    runningRun,
    sending,
    activeAsyncCommands,
    activeAsyncSubagents,
    pendingApprovals.length,
    lastCompletedReply,
  ]);

  useEffect(() => () => {
    onReportMeta(tabKey, null);
  }, [tabKey, onReportMeta]);

  // Auto-scroll stream when pinned to bottom
  const latestRun = orderedRuns[orderedRuns.length - 1];
  const latestDeltaLen = latestRun ? (streamingDeltas[latestRun.id]?.text.length ?? 0) : 0;
  const scrollTrigger = `${orderedRuns.length}:${messages.length}:${latestDeltaLen}:${runningRun?.phase ?? ""}`;
  useEffect(() => {
    if (!open || !active || !pinnedToBottomRef.current) return;
    const el = streamRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
  }, [open, active, scrollTrigger]);

  // Focus composer when tab becomes active and empty
  useEffect(() => {
    if (!open || !active) return;
    if (orderedRuns.length === 0) {
      const raf = requestAnimationFrame(() => composerRef.current?.focus());
      return () => cancelAnimationFrame(raf);
    }
  }, [open, active, boundChannelId, orderedRuns.length]);

  useEffect(() => {
    if (!open || !active || !pendingQuote) return;
    onConsumePendingQuote?.(pendingQuote.id);
    setComposerDraft((prev) => addAgentDraftQuote(prev, {
      text: pendingQuote.text,
      sourceLabel: pendingQuote.sourceLabel,
    }));
    requestAnimationFrame(() => {
      applyPrefillFocusToComposer(composerRef.current, composerDraftStore.getSnapshot().text.length);
    });
  }, [open, active, pendingQuote, onConsumePendingQuote, setComposerDraft, composerDraftStore]);

  const handleStreamScroll = () => {
    const el = streamRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedToBottomRef.current = distanceFromBottom <= 48;
  };

  const handleLoadEarlier = useCallback(async () => {
    if (!boundChannelId || loadingEarlier || !hasEarlier) return;
    const beforeRunId = orderedRuns[0]?.id;
    if (!beforeRunId) return;
    setLoadingEarlier(true);
    try {
      const older = await invoke<Snapshot>("agent_snapshot", {
        channelId: boundChannelId,
        beforeRunId,
      });
      if (activeChannelIdRef.current !== boundChannelId) return;
      setOlderHistory((prev) => ({
        channelId: boundChannelId,
        runs: [...(older.runs ?? []), ...(prev && prev.channelId === boundChannelId ? prev.runs : [])],
        messages: [...(older.messages ?? []), ...(prev && prev.channelId === boundChannelId ? prev.messages : [])],
        hasEarlier: Boolean(older.hasEarlier),
      }));
    } catch (failure) {
      setError(errorText(failure, tr("加载更早记录失败。", "Failed to load earlier messages.")));
    } finally {
      setLoadingEarlier(false);
    }
  }, [boundChannelId, loadingEarlier, hasEarlier, orderedRuns, tr]);

  const handleLoadRunLogs = useCallback((runId: string) => {
    if (onLoadLogs) {
      onLoadLogs(runId);
      return;
    }
    void invoke<{ logs?: CliLogEntry[] } | CliLogEntry[]>("agent_workspace_rpc", {
      method: "run_logs",
      args: { runId, limit: 160 },
    })
      .then((res) => {
        const list = Array.isArray(res) ? res : (res?.logs ?? []);
        setLocalLogsByRun((prev) => ({ ...prev, [runId]: list }));
      })
      .catch(() => {});
  }, [onLoadLogs]);

  const handleStartFresh = useCallback(() => {
    setError("");
    setComposerDraft(emptyAgentDraft());
    onBindChannel(null);
    requestAnimationFrame(() => composerRef.current?.focus());
  }, [onBindChannel, setComposerDraft]);

  const handleResetSession = useCallback(async () => {
    if (!boundChannelId || !selectedAgent) return;
    try {
      await invoke("agent_workspace_rpc", {
        method: "channel_session_reset",
        args: { channelId: boundChannelId, agentId: selectedAgent.id },
      });
    } catch { /* non-fatal */ }
  }, [boundChannelId, selectedAgent]);

  const handleArchiveChannel = useCallback(async (targetId: string) => {
    try {
      await invoke("agent_workspace_rpc", {
        method: "channel_update",
        args: { id: targetId, archived: true },
      });
      onRemoveChannel(targetId);
      if (boundChannelId === targetId) {
        onBindChannel(null);
      }
    } catch (failure) {
      setError(errorText(failure, tr("归档侧边聊天失败。", "Failed to archive side chat.")));
    }
  }, [boundChannelId, onBindChannel, onRemoveChannel, tr]);

  const actionsRef = useRef<SideChatTabActionHandle>({
    startFresh: () => {},
    resetSession: () => {},
    archiveChannel: () => {},
  });
  actionsRef.current = {
    startFresh: handleStartFresh,
    resetSession: () => { void handleResetSession(); },
    archiveChannel: (targetId) => { void handleArchiveChannel(targetId); },
  };

  useEffect(() => {
    onRegisterHandle(tabKey, {
      startFresh: () => actionsRef.current.startFresh(),
      resetSession: () => actionsRef.current.resetSession(),
      archiveChannel: (targetId) => actionsRef.current.archiveChannel(targetId),
    });
    return () => onRegisterHandle(tabKey, null);
  }, [tabKey, onRegisterHandle]);

  const sendDraftPayload = useCallback(async (submission: AgentDraft) => {
    if (sending || runningRun) return;
    if (!selectedAgent) {
      setError(tr("当前工作区暂无可用伙伴。", "No active partner available."));
      return;
    }

    let activeCommand = submission.command ?? null;
    const activeSkills = [...(submission.skills ?? [])];
    let bodyText = submission.text;

    if (!activeCommand && bodyText.trim().startsWith("/")) {
      const parsed = parseLeadingSlashInput(bodyText, availableSkills, BUILTIN_SLASH_COMMANDS);
      if (parsed?.kind === "builtin") {
        if (parsed.command.id === "new") {
          handleStartFresh();
          return;
        }
        if (parsed.command.kind === "mode") {
          if (!parsed.body && !parsed.command.allowEmptyBody && submission.attachments.length === 0 && !(submission.quotes?.length)) {
            setComposerDraft((current) => ({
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
        }
      } else if (parsed?.kind === "skill") {
        if (!activeSkills.some((s) => s.id === parsed.skill.id)) {
          activeSkills.push({
            id: parsed.skill.id,
            name: parsed.skill.name,
            description: parsed.skill.description,
          });
        }
        if (!parsed.body && submission.attachments.length === 0 && !(submission.quotes?.length)) {
          setComposerDraft((current) => ({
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
      text: prependDraftQuotesToText(bodyText, submission.quotes),
      command: activeCommand,
      skills: activeSkills,
      contextRefs: submission.contextRefs,
      browserSources: submission.attachments.map((att) => att.browserSource),
    });

    if (!composedText.trim() && submission.attachments.length === 0) return;

    setError("");
    setSending(true);
    pinnedToBottomRef.current = true;
    try {
      let targetChannelId = boundChannelId;
      if (!targetChannelId) {
        const titleSource = bodyText.trim() || submission.quotes?.[0]?.text || composedText.trim() || submission.attachments[0]?.name || "";
        const title = deriveSideChatTitleLocal(titleSource, tr("侧边聊天", "Side Chat"));
        const created = await invoke<Channel>("agent_workspace_rpc", {
          method: "channel_create",
          args: {
            ...(matterOrgId ? { orgId: matterOrgId } : {}),
            kind: "direct",
            parentTaskId: matterId,
            primaryAgentId: selectedAgent.id,
            title,
            ...(matterWorkspacePath ? { defaultCwd: matterWorkspacePath } : {}),
          },
        });
        targetChannelId = created.id;
        activeChannelIdRef.current = created.id;
        onUpsertChannel(created);
        onBindChannel(created.id, created.title);
      }

      const attachments = await encodeDraftAttachments(submission.attachments);

      setComposerDraft(emptyAgentDraft());
      await invoke("agent_send", {
        request: {
          requestId: submission.requestId || crypto.randomUUID(),
          text: composedText,
          attachments,
          channelId: targetChannelId,
          agentId: selectedAgent.id,
          mentions: [],
        },
      });
      await loadSnapshot(targetChannelId, true);
    } catch (failure) {
      setError(errorText(failure, tr("发送失败，请重试。", "Failed to send message.")));
    } finally {
      setSending(false);
    }
  }, [
    sending,
    runningRun,
    selectedAgent,
    availableSkills,
    boundChannelId,
    matterOrgId,
    matterId,
    matterWorkspacePath,
    handleStartFresh,
    onUpsertChannel,
    onBindChannel,
    setComposerDraft,
    loadSnapshot,
    tr,
  ]);

  const sendPlainText = useCallback(async (rawText: string) => {
    const clean = rawText.trim();
    if (!clean) return;
    await sendDraftPayload({
      ...emptyAgentDraft(),
      requestId: crypto.randomUUID(),
      text: clean,
    });
  }, [sendDraftPayload]);

  const handleStop = useCallback(async () => {
    if (!runningRun || stopping) return;
    setStopping(true);
    try {
      await invoke("agent_stop", { runId: runningRun.id });
      if (boundChannelId) {
        await loadSnapshot(boundChannelId, true);
      }
    } catch (failure) {
      setError(errorText(failure, tr("停止失败。", "Failed to stop run.")));
    } finally {
      setStopping(false);
    }
  }, [runningRun, stopping, boundChannelId, loadSnapshot, tr]);

  const handleSearchWorkspaceFiles = useCallback(async (query: string): Promise<WorkspaceFileEntry[]> => {
    try {
      const res = await invoke<{ entries?: WorkspaceFileEntry[] }>("agent_workspace_rpc", {
        method: "workspace_files_search",
        args: { scope: "matter", taskId: matterId, query, limit: 16 },
      });
      return Array.isArray(res?.entries) ? res.entries : [];
    } catch {
      return [];
    }
  }, [matterId]);

  const handleCopyText = useCallback((msgId: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedMsgId(msgId);
      window.setTimeout(() => setCopiedMsgId((curr) => (curr === msgId ? null : curr)), 1600);
    }).catch(() => {});
  }, []);

  const quickStarters = useMemo(() => [
    tr("梳理当前任务进展与潜在风险", "Summarize current task progress & risks"),
    tr("帮我检查当前工作区改动", "Inspect current workspace changes"),
    tr("讨论一下更优的实现方案", "Brainstorm a better approach"),
  ], [tr]);

  const hasRuns = orderedRuns.length > 0;
  const sideChatQuoteSource = formatSideChatSourceLabel(
    boundChannel?.title,
    tr("来自侧边聊天", "From Side Chat"),
  );
  const taskContextLabel = [matterProjectName, matterTitle].filter(Boolean).join(" · ")
    || tr("已关联当前任务", "Linked to current task");
  const taskContextTooltip = [
    matterTitle ? `${tr("关联主任务", "Linked task")}: ${matterTitle}` : "",
    matterProjectName ? `${tr("项目", "Project")}: ${matterProjectName}` : "",
    matterWorkspacePath ? `${tr("目录", "Workspace")}: ${matterWorkspacePath}` : "",
  ].filter(Boolean).join("\n");

  return (
    <div
      className="pp-sidechat-pane pp-chat-main agent-view"
      data-compact-stream="true"
    >
      {/* Main-chat-parity conversation stream */}
      <div ref={setStreamNode} className="agent-history pp-sidechat-stream" onScroll={handleStreamScroll}>
        <div className="agent-history-inner pp-sidechat-stream-inner">
          {loadingSnapshot && !hasRuns ? (
            <div className="pp-sidechat-empty">
              <span className="pp-sidechat-loading-hint">{tr("正在加载对话…", "Loading side chat…")}</span>
            </div>
          ) : !hasRuns ? (
            <div className="pp-sidechat-empty">
              <div className="pp-sidechat-empty-icon" aria-hidden="true">
                <SidebarExtensionGlyph kind="sidechat" size={20} />
              </div>
              <div className="pp-sidechat-empty-title">
                {tr("围绕当前任务讨论", "Discuss this task")}
              </div>
              {(matterProjectName || matterTitle || matterWorkspacePath) && (
                <Tooltip
                  content={taskContextTooltip}
                  placement="down"
                  renderAnchor={(props) => (
                    <span {...props} className="pp-sidechat-context-pill">
                      <span className="pp-sidechat-context-dot" aria-hidden="true" />
                      <span>{taskContextLabel}</span>
                    </span>
                  )}
                />
              )}
              <p className="pp-sidechat-empty-desc">
                {tr(
                  "独立于主任务流，不阻塞主任务执行；自动带入当前任务与工作区上下文，回答可一键引用回主任务或转为新任务。",
                  "Runs independently beside the main task without blocking it, with full task & workspace context. Quote replies back or spin off new tasks in one click.",
                )}
              </p>
              <div className="pp-sidechat-starters">
                {quickStarters.map((starter) => (
                  <button
                    key={starter}
                    type="button"
                    className="pp-sidechat-starter-chip"
                    onClick={() => { void sendPlainText(starter); }}
                  >
                    {starter}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <MatterReplyInteractionProvider
              busy={sending || Boolean(runningRun)}
              onSendPrompt={(prompt) => { void sendPlainText(prompt); }}
              onPrefillPrompt={(prompt) => {
                setComposerDraft((prev) => ({ ...prev, text: prompt, requestId: crypto.randomUUID() }));
                requestAnimationFrame(() => composerRef.current?.focus());
              }}
            >
              {hasEarlier && (
                <div className="pp-sidechat-earlier-wrap">
                  <button
                    type="button"
                    className="pp-text-link"
                    disabled={loadingEarlier}
                    onClick={() => { void handleLoadEarlier(); }}
                  >
                    {loadingEarlier ? tr("正在加载更早记录…", "Loading earlier…") : tr("加载更早对话", "Load earlier messages")}
                  </button>
                </div>
              )}
              {orderedRuns.map((run, runIdx, allRuns) => {
                const runMessages = messagesByRun.get(run.id) ?? EMPTY_RUN_MESSAGES;
                const runAgent = (run.agentId ? agentsById.get(run.agentId) : undefined) ?? selectedAgent;
                const agentProvider = runAgent?.runtimeProviderId ? providersById.get(runAgent.runtimeProviderId) : undefined;
                const runProvider = (run.runtimeProviderId ? providersById.get(run.runtimeProviderId) : undefined)
                  ?? (agentProvider && (!run.runtimeKind || agentProvider.kind === run.runtimeKind) ? agentProvider : undefined);
                const runLogs = logsByRun[run.id] ?? localLogsByRun[run.id];
                const turnCopiedMsgId = copiedMsgId && runMessages.some((m) => m.id === copiedMsgId)
                  ? copiedMsgId
                  : null;
                return (
                  <ChatTurnRow
                    key={run.id}
                    run={run}
                    runMessages={runMessages}
                    runAgent={runAgent}
                    runProvider={runProvider}
                    runMatters={EMPTY_RUN_MATTERS}
                    runDocs={EMPTY_RUN_DOCS}
                    logs={runLogs}
                    agents={activeAgents as AgentProfile[]}
                    agentsById={agentsById}
                    playbooks={playbooks as QuickAction[]}
                    skills={availableSkills as ComposerSkillItem[]}
                    copiedMsgId={turnCopiedMsgId}
                    activeDocId={null}
                    activeSidebarArtifactId={null}
                    activeSidebarTaskId={null}
                    currentExternalLink={undefined}
                    currentExternalHeaderBadge={null}
                    canManualSendToExternal={false}
                    currentExternalBotLabel=""
                    sentExternalMsgIds={EMPTY_SENT_EXTERNAL}
                    guidanceMessageIds={secretGuidanceIdsByRun.get(run.id)}
                    isHistorical={allRuns.length >= 16 && runIdx < allRuns.length - 8 && run.status !== "running"}
                    isLatestRun={runIdx === allRuns.length - 1}
                    canRecoverRun={
                      runIdx === allRuns.length - 1
                      && (run.status === "interrupted" || run.status === "failed")
                      && !sending
                      && !runningRun
                      && pendingApprovals.length === 0
                    }
                    onRecoverRun={(failedRun, originalUserText) => {
                      if (sending || Boolean(runningRun) || !boundChannelId) return;
                      const status = failedRun.status === "failed" ? "failed" : "interrupted";
                      const prompt = buildDirectChatResumePrompt(status, originalUserText);
                      return sendPlainText(prompt);
                    }}
                    canEditResend={
                      !sending
                      && !runningRun
                      && pendingApprovals.length === 0
                      && run.status !== "running"
                      && Boolean(boundChannelId)
                    }
                    subsequentTurnCount={Math.max(0, allRuns.length - 1 - runIdx)}
                    onEditResend={async (targetRun, nextText) => {
                      if (sending || Boolean(runningRun) || !boundChannelId) return;
                      const trimmed = nextText.trim();
                      if (!trimmed) return;
                      await invoke("agent_workspace_rpc", {
                        method: "channel_rewind_to_run",
                        args: { channelId: boundChannelId, runId: targetRun.id },
                      });
                      await loadSnapshot(boundChannelId, true);
                      await sendPlainText(trimmed);
                    }}
                    onOpenAgentById={() => {}}
                    onOpenLink={onOpenLink}
                    onCopyMessage={handleCopyText}
                    onLoadLogs={handleLoadRunLogs}
                    onPreviewArtifact={setPreviewArtifact}
                    onPreviewToolImage={setPreviewToolImage}
                    onOpenDocumentInSidebar={() => {}}
                    onOpenMatterInSidebar={() => {}}
                    onRequestExternalSend={() => {}}
                    renderAssistantExtraActions={({ text }) => (
                      text.trim() ? (
                        <>
                          <button
                            type="button"
                            className="pp-sidechat-action-btn"
                            onClick={() => {
                              onReferenceToMainTask(
                                formatReferenceQuote(sideChatQuoteSource, text),
                              );
                            }}
                          >
                            {tr("引用回主任务", "Quote to Task")}
                          </button>
                          {onCreateNewTask && (
                            <button
                              type="button"
                              className="pp-sidechat-action-btn"
                              onClick={() => {
                                onCreateNewTask({
                                  agentId: runAgent?.id,
                                  text: text.trim(),
                                  projectId: matterProjectId ?? undefined,
                                  sourceMatterId: matterId,
                                });
                              }}
                            >
                              {tr("转为新任务", "New Task")}
                            </button>
                          )}
                        </>
                      ) : null
                    )}
                  />
                );
              })}
            </MatterReplyInteractionProvider>
          )}
        </div>
      </div>

      <ConversationSelectionQuoteBar
        container={streamEl}
        disabled={!open || !active || !hasRuns}
        primaryAction={{
          label: tr("引用", "Quote"),
          shortcutKey: "L",
          onSelect: (quotedText) => {
            setComposerDraft((prev) => addAgentDraftQuote(prev, { text: quotedText }));
            requestAnimationFrame(() => {
              applyPrefillFocusToComposer(composerRef.current, composerDraftStore.getSnapshot().text.length);
            });
          },
        }}
        secondaryAction={{
          label: tr("引用回主任务", "Quote to Task"),
          shortcutKey: "E",
          onSelect: (quotedText) => {
            if (onQuoteSelectionToMainTask) {
              onQuoteSelectionToMainTask({
                text: quotedText,
                sourceLabel: sideChatQuoteSource,
                includeSourceInPrompt: true,
              });
            } else {
              onReferenceToMainTask(formatReferenceQuote(sideChatQuoteSource, quotedText));
            }
          },
        }}
      />

      {/* Live docks — exact parity with main conversation */}
      {boundChannelId && selectedAgent && (
        <CapabilityDock
          key={boundChannelId}
          workspace={sideChatCapabilities}
          onOpenTab={(tabId) => onOpenBrowserTab?.(tabId)}
        />
      )}

      {pendingApprovals.length > 0 && (
        <div className="pp-sidechat-dock-wrap">
          <ComposerApprovalDock
            className="pp-sidechat-approval-dock"
            approvals={pendingApprovals}
            agentsById={agentsById}
            focusedApprovalId={focusedApprovalId}
            onConsumeFocusedApproval={onConsumeFocusedApproval}
            onResolve={async (id, status, chosenOptionId, note, extra) => {
              const res = await onResolveApproval(id, status, chosenOptionId, note, extra);
              if (boundChannelId) {
                await loadSnapshot(boundChannelId, true);
              }
              return res;
            }}
            onSecretSubmitted={() => {
              if (boundChannelId) void loadSnapshot(boundChannelId, true);
            }}
            onOpenLink={onOpenLink}
            contextTitle={boundChannel?.title || matterTitle}
          />
        </div>
      )}

      {(activeAsyncSubagents.length > 0 || activeAsyncCommands.length > 0 || activeWakeupWatches.length > 0) && (
        <div className="pp-sidechat-async-docks-stack">
          {activeAsyncSubagents.length > 0 && (
            <div className="pp-sidechat-dock-wrap">
              <ActiveAsyncSubagentDock
                subagents={activeAsyncSubagents}
                onCancelSubagent={async (jobId) => {
                  if (onCancelAsyncSubagent) {
                    await onCancelAsyncSubagent(jobId);
                  } else {
                    await invoke("agent_workspace_rpc", { method: "async_subagent_cancel", args: { jobId } });
                  }
                  if (boundChannelId) await loadSnapshot(boundChannelId, true);
                }}
                onFetchStatus={onFetchAsyncSubagentStatus
                  ?? ((jobId) => invoke<AsyncSubagentInspectSnapshot | null>("agent_workspace_rpc", {
                    method: "async_subagent_status",
                    args: { jobId },
                  }))}
              />
            </div>
          )}

          {activeAsyncCommands.length > 0 && (
            <div className="pp-sidechat-dock-wrap">
              <ActiveAsyncCommandDock
                commands={activeAsyncCommands}
                partnerName={selectedAgent?.name}
                onCancelCommand={async (jobId) => {
                  if (onCancelAsyncCommand) {
                    await onCancelAsyncCommand(jobId);
                  } else {
                    await invoke("agent_workspace_rpc", { method: "async_command_cancel", args: { jobId } });
                  }
                  if (boundChannelId) await loadSnapshot(boundChannelId, true);
                }}
                onFetchStatus={onFetchAsyncCommandStatus
                  ?? ((jobId) => invoke<AsyncCommandInspectSnapshot | null>("agent_workspace_rpc", {
                    method: "async_command_status",
                    args: { jobId, tailChars: 4_000 },
                  }))}
              />
            </div>
          )}

          {activeWakeupWatches.length > 0 && (
            <div className="pp-sidechat-dock-wrap">
              <ActiveWakeupWatchDock
                watches={activeWakeupWatches}
                partnerName={selectedAgent?.name}
                onCancelWatch={async (watchId, triggerId) => {
                  if (onCancelWakeupWatch) {
                    await onCancelWakeupWatch(watchId, triggerId);
                  } else {
                    await invoke("agent_workspace_rpc", {
                      method: "wakeup_watch_cancel",
                      args: { watchId, ...(triggerId ? { triggerId } : {}) },
                    });
                  }
                  if (boundChannelId) await loadSnapshot(boundChannelId, true);
                }}
                onCheckWatchNow={async (watchId, triggerId) => {
                  const res = onCheckWakeupWatchNow
                    ? await onCheckWakeupWatchNow(watchId, triggerId)
                    : await invoke<WakeupWatchCheckNowResponse | null>("agent_workspace_rpc", {
                        method: "wakeup_watch_check_now",
                        args: { watchId, ...(triggerId ? { triggerId } : {}) },
                      });
                  if (boundChannelId) await loadSnapshot(boundChannelId, true);
                  return res;
                }}
                onTriggerWatchNow={async (watchId) => {
                  if (onTriggerWakeupWatchNow) {
                    await onTriggerWakeupWatchNow(watchId);
                  } else {
                    await invoke("agent_workspace_rpc", { method: "wakeup_watch_trigger_now", args: { watchId } });
                  }
                  if (boundChannelId) await loadSnapshot(boundChannelId, true);
                }}
              />
            </div>
          )}
        </div>
      )}

      {/* Full Main-Chat Composer */}
      <div className="pp-sidechat-composer-shell">
        <IsolatedAgentComposer
          composer={composerRef}
          draftStore={composerDraftStore}
          returnOrgId={matterOrgId}
          currentAgentId={selectedAgent?.id}
          browserScopeId={boundChannelId ? `channel:${boundChannelId}` : `task:${matterId}`}
          mentionAgents={[]}
          mentionPartnerMap={agentsById}
          slashCommands={SIDECHAT_SLASH_COMMANDS}
          playbooks={playbooks}
          projects={projects}
          activeProjectId={matterProjectId}
          availableSkills={availableSkills}
          mentionDocuments={mentionDocuments}
          onSearchWorkspaceFiles={handleSearchWorkspaceFiles}
          onExecuteSlashAction={async (cmd) => {
            if (cmd.id === "new") {
              handleStartFresh();
            }
          }}
          onSelectPlaybook={(pb, rem) => {
            const template = pb.promptTemplate ?? "";
            if (!template) return;
            const vars = extractPlaybookVariables(template);
            const nextText = (vars.length === 1 && rem.trim()) || vars.length === 0
              ? applyPlaybookVariables(template, {}, rem)
              : (rem.trim() ? `${template}\n\n${rem.trim()}` : template);
            setComposerDraft((current) => ({
              ...current,
              text: nextText,
              requestId: crypto.randomUUID(),
            }));
          }}
          onOpenLink={onOpenLink}
          label={tr("侧边聊天消息", "Side chat message")}
          placeholder={
            !runningRun && activeAsyncSubagents.some((s) => s.wakeOnComplete)
              ? tr("跨引擎子代理运行中，完成后自动续跑；也可随时发送新消息…", "Sub-agent running; will resume automatically when done. You can still send a new message…")
              : !runningRun && activeAsyncCommands.some((c) => c.wakeOnComplete)
                ? tr("后台命令执行中，完成后自动续跑；也可随时发送新消息…", "Background command running; will resume automatically when done. You can still send a new message…")
                : tr("围绕当前任务提问或讨论，输入 / 唤起指令，@ 引用文件或文档…", "Ask or discuss this task — / for commands, @ for files & docs…")
          }
          pending={sending}
          available={Boolean(selectedAgent && !sending && !runningRun)}
          notice={error || undefined}
          onDismissNotice={() => setError("")}
          showStop={Boolean(runningRun)}
          onSubmit={sendDraftPayload}
          onOpenTask={() => {}}
          onOpenMessage={() => {}}
          runActions={runningRun ? (
            <Tooltip
              content={stopping ? tr("正在停止", "Stopping") : tr("停止", "Stop")}
              placement="up"
              renderAnchor={(props) => (
                <Button
                  {...props}
                  variant="filled"
                  iconOnly
                  disabled={stopping}
                  aria-label={stopping ? tr("正在停止", "Stopping") : tr("停止", "Stop")}
                  onClick={() => { void handleStop(); }}
                >
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                    <rect x="4" y="4" width="8" height="8" rx="1.5" />
                  </svg>
                </Button>
              )}
            />
          ) : undefined}
        />
      </div>

      {/* Artifact & Tool Image Preview Modals */}
      {previewArtifact && (
        <Modal
          open
          className="agent-form-modal agent-preview-modal"
          title={previewArtifact.name}
          onCancel={() => setPreviewArtifact(null)}
        >
          <AgentArtifactPreview
            artifact={previewArtifact}
            onClose={() => setPreviewArtifact(null)}
            onOpenLink={onOpenLink}
          />
        </Modal>
      )}
      {previewToolImage && (
        <Modal
          open
          className="agent-form-modal agent-preview-modal"
          title={previewToolImage.name}
          onCancel={() => setPreviewToolImage(null)}
        >
          <ToolImagePreview
            target={previewToolImage}
            onClose={() => setPreviewToolImage(null)}
            onOpenLink={onOpenLink}
          />
        </Modal>
      )}
    </div>
  );
}

export function useTaskSideChatExtension(options: UseTaskSideChatExtensionOptions): {
  extension: ConversationSidebarExtension | null;
  channels: readonly Channel[];
  refreshChannels: () => void;
  quoteToActiveTab: (quote: { text: string; sourceLabel?: string }) => void;
} {
  const {
    enabled,
    matterId,
    matterTitle,
    matterOrgId,
    matterProjectId,
    matterProjectName,
    matterWorkspacePath,
    ownerAgentId,
    agents,
    agentsById,
    runtimeProviders = [],
    projects = [],
    playbooks = [],
    availableSkills = [],
    mentionDocuments = [],
    approvals,
    logsByRun = {},
    focusedApprovalId,
    onConsumeFocusedApproval,
    onLoadLogs,
    onOpenLink,
    onOpenBrowserTab,
    onResolveApproval,
    onCancelAsyncCommand,
    onFetchAsyncCommandStatus,
    onCancelAsyncSubagent,
    onFetchAsyncSubagentStatus,
    onCancelWakeupWatch,
    onCheckWakeupWatchNow,
    onTriggerWakeupWatchNow,
    onBindSideChatTab,
    onReferenceToMainTask,
    onQuoteSelectionToMainTask,
    onCreateNewTask,
  } = options;
  const { tr } = useI18n();

  const [channels, setChannels] = useState<Channel[]>([]);
  const [tabMetaById, setTabMetaById] = useState<Record<string, SideChatTabRuntimeMeta>>({});
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [pendingQuote, setPendingQuote] = useState<{ id: string; text: string; sourceLabel?: string } | null>(null);
  const handlesRef = useRef<Map<string, SideChatTabActionHandle>>(new Map());

  const quoteToActiveTab = useCallback((quote: { text: string; sourceLabel?: string }) => {
    if (!quote.text.trim()) return;
    setPendingQuote({ id: crypto.randomUUID(), text: quote.text, sourceLabel: quote.sourceLabel });
  }, []);

  const consumePendingQuote = useCallback((id: string) => {
    setPendingQuote((prev) => (prev && prev.id === id ? null : prev));
  }, []);

  const activeAgents = useMemo(
    () => agents.filter((a) => !a.archived && (!matterOrgId || !a.orgId || a.orgId === matterOrgId)),
    [agents, matterOrgId],
  );
  const mutableAgentsById = useMemo(() => new Map(agentsById), [agentsById]);
  const providersById = useMemo(
    () => new Map(runtimeProviders.map((p) => [p.id, p])),
    [runtimeProviders],
  );

  const refreshChannels = useCallback(() => {
    if (!enabled || !matterId) return;
    void invoke<Channel[]>("agent_workspace_rpc", {
      method: "channels_list",
      args: { parentTaskId: matterId },
    })
      .then((list) => {
        if (Array.isArray(list)) {
          setChannels(list);
        }
      })
      .catch(() => {});
  }, [enabled, matterId]);

  useEffect(() => {
    setChannels([]);
    setTabMetaById({});
    setHistoryMenuOpen(false);
    handlesRef.current.clear();
    if (enabled && matterId) {
      refreshChannels();
    }
  }, [enabled, matterId, refreshChannels]);

  const handleUpsertChannel = useCallback((next: Channel) => {
    setChannels((prev) => {
      const rest = prev.filter((ch) => ch.id !== next.id);
      return [next, ...rest];
    });
  }, []);

  const handleRemoveChannel = useCallback((channelId: string) => {
    setChannels((prev) => prev.filter((ch) => ch.id !== channelId));
  }, []);

  const handleReportMeta = useCallback((tabKey: string, meta: SideChatTabRuntimeMeta | null) => {
    setTabMetaById((prev) => {
      if (!meta) {
        if (!(tabKey in prev)) return prev;
        const next = { ...prev };
        delete next[tabKey];
        return next;
      }
      const curr = prev[tabKey];
      if (
        curr
        && curr.channelId === meta.channelId
        && curr.title === meta.title
        && curr.agentId === meta.agentId
        && curr.isRunning === meta.isRunning
        && curr.pendingApprovalCount === meta.pendingApprovalCount
        && curr.lastReplyText === meta.lastReplyText
      ) {
        return prev;
      }
      return { ...prev, [tabKey]: meta };
    });
  }, []);

  const handleRegisterHandle = useCallback((tabKey: string, handle: SideChatTabActionHandle | null) => {
    if (handle) handlesRef.current.set(tabKey, handle);
    else handlesRef.current.delete(tabKey);
  }, []);

  const channelsById = useMemo(
    () => new Map(channels.map((ch) => [ch.id, ch])),
    [channels],
  );

  const extension = useMemo<ConversationSidebarExtension | null>(() => {
    if (!enabled || !matterId) return null;
    return {
      id: "sidechat",
      label: tr("侧边聊天", "Side Chat"),
      icon: "sidechat",
      launcherGroup: "primary",
      keepAlive: true,
      badge: channels.length,
      resolveTabLabel: (tab) => {
        const meta = tabMetaById[tab.id];
        if (meta?.title?.trim()) return meta.title.trim();
        if (tab.sideChatChannelId) {
          const ch = channelsById.get(tab.sideChatChannelId);
          if (ch?.title?.trim()) return ch.title.trim();
        }
        return tab.title?.trim() || tr("侧边聊天", "Side Chat");
      },
      resolveTabStatusDot: (tab) => {
        const meta = tabMetaById[tab.id];
        const chId = tab.sideChatChannelId ?? meta?.channelId;
        const livePendingCount = chId && approvals
          ? selectChannelPendingApprovals(approvals, chId).length
          : (meta?.pendingApprovalCount ?? 0);
        if (livePendingCount > 0) {
          return { tone: "warn", label: tr("侧边聊天等待确认", "Side chat needs confirmation") };
        }
        if (meta?.isRunning) {
          return { tone: "busy", label: tr("侧边聊天回复中", "Side chat responding") };
        }
        return undefined;
      },
      resolveTabWorkbenchSource: (tab): WorkbenchSource | null => {
        const meta = tabMetaById[tab.id];
        const chId = tab.sideChatChannelId ?? meta?.channelId;
        if (!chId) return null;
        const ch = channelsById.get(chId);
        return {
          kind: "tasks",
          key: `sidechat:${chId}`,
          label: ch?.title || meta?.title || tr("侧边聊天", "Side Chat"),
          locator: `sideChatChannelId: ${chId}`,
        };
      },
      onTabEscape: () => {
        if (historyMenuOpen) {
          setHistoryMenuOpen(false);
          return true;
        }
        return false;
      },
      onEscape: () => {
        if (historyMenuOpen) {
          setHistoryMenuOpen(false);
          return true;
        }
        return false;
      },
      renderHeaderActions: ({ open, active, usesExternalHeader, tab }) => {
        const tabKey = tab?.id ?? "default";
        const boundChannelId = tab?.sideChatChannelId ?? tabMetaById[tabKey]?.channelId ?? null;
        return (
          <SideChatHeaderActions
            tabKey={tabKey}
            open={open}
            active={active}
            usesExternalHeader={usesExternalHeader}
            boundChannelId={boundChannelId}
            channels={channels}
            workspaceApprovals={approvals}
            historyOpen={historyMenuOpen}
            onHistoryOpenChange={setHistoryMenuOpen}
            onRefreshChannels={refreshChannels}
            onSelectChannel={(ch) => {
              if (tab) {
                onBindSideChatTab?.(tab.id, ch.id, ch.title);
              }
            }}
            onStartFresh={() => {
              const handle = handlesRef.current.get(tabKey);
              if (handle) {
                handle.startFresh();
              } else if (tab) {
                onBindSideChatTab?.(tab.id, null);
              }
            }}
            onArchiveChannel={(channelId) => {
              handlesRef.current.get(tabKey)?.archiveChannel(channelId);
            }}
          />
        );
      },
      renderContent: ({ open, active, tab }) => {
        const tabKey = tab?.id ?? "default";
        return (
          <TaskSideChatTabPane
            key={tabKey}
            tabKey={tabKey}
            open={open}
            active={active}
            boundChannelId={tab?.sideChatChannelId ?? null}
            matterId={matterId}
            matterTitle={matterTitle}
            matterOrgId={matterOrgId}
            matterProjectId={matterProjectId}
            matterProjectName={matterProjectName}
            matterWorkspacePath={matterWorkspacePath}
            ownerAgentId={ownerAgentId}
            activeAgents={activeAgents}
            agentsById={mutableAgentsById}
            providersById={providersById}
            projects={projects}
            playbooks={playbooks}
            availableSkills={availableSkills}
            mentionDocuments={mentionDocuments}
            workspaceApprovals={approvals}
            logsByRun={logsByRun}
            focusedApprovalId={focusedApprovalId}
            onConsumeFocusedApproval={onConsumeFocusedApproval}
            onLoadLogs={onLoadLogs}
            channels={channels}
            onUpsertChannel={handleUpsertChannel}
            onRemoveChannel={handleRemoveChannel}
            onBindChannel={(channelId, title) => {
              if (tab) {
                onBindSideChatTab?.(tab.id, channelId, title);
              }
            }}
            onReportMeta={handleReportMeta}
            onRegisterHandle={handleRegisterHandle}
            onOpenLink={onOpenLink}
            onOpenBrowserTab={onOpenBrowserTab}
            onResolveApproval={onResolveApproval}
            onCancelAsyncCommand={onCancelAsyncCommand}
            onFetchAsyncCommandStatus={onFetchAsyncCommandStatus}
            onCancelAsyncSubagent={onCancelAsyncSubagent}
            onFetchAsyncSubagentStatus={onFetchAsyncSubagentStatus}
            onCancelWakeupWatch={onCancelWakeupWatch}
            onCheckWakeupWatchNow={onCheckWakeupWatchNow}
            onTriggerWakeupWatchNow={onTriggerWakeupWatchNow}
            onReferenceToMainTask={onReferenceToMainTask}
            onQuoteSelectionToMainTask={onQuoteSelectionToMainTask}
            onCreateNewTask={onCreateNewTask}
            pendingQuote={pendingQuote}
            onConsumePendingQuote={consumePendingQuote}
          />
        );
      },
    };
  }, [
    enabled,
    matterId,
    matterTitle,
    matterOrgId,
    matterProjectId,
    matterProjectName,
    matterWorkspacePath,
    ownerAgentId,
    activeAgents,
    agentsById,
    mutableAgentsById,
    providersById,
    projects,
    playbooks,
    availableSkills,
    mentionDocuments,
    approvals,
    logsByRun,
    focusedApprovalId,
    onConsumeFocusedApproval,
    onLoadLogs,
    channels,
    channelsById,
    tabMetaById,
    historyMenuOpen,
    handleUpsertChannel,
    handleRemoveChannel,
    refreshChannels,
    onBindSideChatTab,
    handleReportMeta,
    handleRegisterHandle,
    onOpenLink,
    onOpenBrowserTab,
    onResolveApproval,
    onCancelAsyncCommand,
    onFetchAsyncCommandStatus,
    onCancelAsyncSubagent,
    onFetchAsyncSubagentStatus,
    onCancelWakeupWatch,
    onCheckWakeupWatchNow,
    onTriggerWakeupWatchNow,
    onReferenceToMainTask,
    onQuoteSelectionToMainTask,
    onCreateNewTask,
    pendingQuote,
    consumePendingQuote,
    tr,
  ]);

  return {
    extension,
    channels,
    refreshChannels,
    quoteToActiveTab,
  };
}
