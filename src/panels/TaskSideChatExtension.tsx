import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type {
  AgentProfile,
  ApprovalRequest,
  Channel,
  ConversationMessage,
  Run,
  Snapshot,
} from "../../packages/agent/protocol.ts";
import { Tooltip } from "../../packages/ui/index.js";
import type { ApprovalResolveExtra, ApprovalResolveOutcome } from "../shared/approval-presentation.ts";
import { useI18n } from "../shared/i18n";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { AgentMarkdown } from "./AgentMarkdown";
import { ComposerApprovalDock } from "./ComposerApprovalDock";
import type { ConversationSidebarExtension } from "./ConversationSidebar";
import { formatRelativeDay } from "./DocumentSidebar";
import { PartnerAvatar } from "./PartnerAvatar";
import type { WorkbenchSource } from "./workbench-context";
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
  onOpenLink: (url: string) => void;
  onResolveApproval: (
    id: string,
    status: "approved" | "rejected",
    chosenOptionId?: string,
    note?: string,
    extra?: ApprovalResolveExtra,
  ) => Promise<ApprovalResolveOutcome | void> | void;
  onBindSideChatTab?: (tabId: string, channelId: string | null, title?: string) => void;
  onReferenceToMainTask: (text: string) => void;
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
  toggleHistory: () => void;
  startFresh: () => void;
  resetSession: () => void;
  escape: () => boolean;
}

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

function formatReferenceQuote(partnerName: string, text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const clipped = trimmed.length > 1800 ? `${trimmed.slice(0, 1800).trimEnd()}\n…` : trimmed;
  const quoted = clipped
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `【来自侧边聊天 · ${partnerName}】\n${quoted}\n\n`;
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
      <path d="M8 3.2v9.6M3.2 8h9.6" />
    </svg>
  );
}

function ChevronDownMiniGlyph() {
  return (
    <svg aria-hidden="true" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4.2 6.2 8 10l3.8-3.8" />
    </svg>
  );
}

function SendArrowGlyph() {
  return (
    <svg aria-hidden="true" width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 12.6V3.6M4.2 7.2 8 3.4l3.8 3.8" />
    </svg>
  );
}

function StopSquareGlyph() {
  return (
    <svg aria-hidden="true" width="11" height="11" viewBox="0 0 12 12" fill="currentColor">
      <rect x="2" y="2" width="8" height="8" rx="1.8" />
    </svg>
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
  agentsById: ReadonlyMap<string, AgentProfile>;
  channels: readonly Channel[];
  onUpsertChannel: (channel: Channel) => void;
  onRemoveChannel: (channelId: string) => void;
  onRefreshChannels: () => void;
  onBindChannel: (channelId: string | null, title?: string) => void;
  onReportMeta: (tabKey: string, meta: SideChatTabRuntimeMeta | null) => void;
  onRegisterHandle: (tabKey: string, handle: SideChatTabActionHandle | null) => void;
  onOpenLink: (url: string) => void;
  onResolveApproval: UseTaskSideChatExtensionOptions["onResolveApproval"];
  onReferenceToMainTask: (text: string) => void;
  onCreateNewTask?: (prefill: TaskSideChatNewTaskPrefill) => void;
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
  channels,
  onUpsertChannel,
  onRemoveChannel,
  onRefreshChannels,
  onBindChannel,
  onReportMeta,
  onRegisterHandle,
  onOpenLink,
  onResolveApproval,
  onReferenceToMainTask,
  onCreateNewTask,
}: TaskSideChatTabPaneProps) {
  const { tr } = useI18n();
  const ime = useImeCompositionGuard();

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

  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const [loadingSnapshot, setLoadingSnapshot] = useState(false);
  const [streamingDeltas, setStreamingDeltas] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [partnerMenuOpen, setPartnerMenuOpen] = useState(false);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [expandedLogs, setExpandedLogs] = useState<Record<string, { open: boolean; loading: boolean; lines: string[]; error?: string }>>({});
  const [elapsedTick, setElapsedTick] = useState(0);

  const streamRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const activeChannelIdRef = useRef<string | null>(boundChannelId);
  activeChannelIdRef.current = boundChannelId;

  const loadApprovals = useCallback(async (targetChannelId: string) => {
    if (!targetChannelId) return;
    try {
      const list = await invoke<ApprovalRequest[]>("agent_workspace_rpc", {
        method: "approvals_list",
        args: { channelId: targetChannelId, status: "pending" },
      });
      if (activeChannelIdRef.current !== targetChannelId) return;
      setPendingApprovals(Array.isArray(list) ? list.filter((ap) => ap.status === "pending") : []);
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
    setExpandedLogs({});
    if (!boundChannelId) {
      setSnapshot(null);
      setPendingApprovals([]);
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
        setStreamingDeltas((prev) => (prev[payload.runId] === payload.text
          ? prev
          : { ...prev, [payload.runId]: payload.text }));
      }),
      listen<Snapshot>("agent-event", ({ payload }) => {
        if (!mounted || !payload || payload.channelId !== boundChannelId) return;
        setSnapshot(payload);
        void loadApprovals(boundChannelId);
        setStreamingDeltas((prev) => {
          const runningIds = new Set(payload.runs.filter((r) => r.status === "running").map((r) => r.id));
          let changed = false;
          const next: Record<string, string> = {};
          for (const [rid, text] of Object.entries(prev)) {
            if (runningIds.has(rid)) next[rid] = text;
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

  const runs = useMemo(() => snapshot?.runs ?? [], [snapshot?.runs]);
  const messages = useMemo(() => snapshot?.messages ?? [], [snapshot?.messages]);
  const runningRun = useMemo<Run | undefined>(
    () => runs.find((r) => r.status === "running"),
    [runs],
  );

  // Elapsed timer while streaming
  useEffect(() => {
    if (!runningRun) return;
    const timer = window.setInterval(() => setElapsedTick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [runningRun?.id]);

  // Build ordered turns (run + its user & assistant messages)
  const turns = useMemo(() => {
    const msgsByRun = new Map<string, ConversationMessage[]>();
    for (const msg of messages) {
      if (!msg.runId) continue;
      const list = msgsByRun.get(msg.runId) ?? [];
      list.push(msg);
      msgsByRun.set(msg.runId, list);
    }
    const orderedRuns = [...runs].sort((a, b) => a.createdAt - b.createdAt);
    return orderedRuns.map((run) => {
      const runMsgs = (msgsByRun.get(run.id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
      const userMsg = runMsgs.find((m) => m.role === "user");
      const assistantMsgs = runMsgs.filter((m) => m.role === "assistant");
      const latestAssistant = assistantMsgs[assistantMsgs.length - 1];
      const deltaText = streamingDeltas[run.id];
      const assistantText = deltaText !== undefined && deltaText.length >= (latestAssistant?.text.length ?? 0)
        ? deltaText
        : (latestAssistant?.text ?? "");
      return {
        run,
        userMsg,
        assistantMsg: latestAssistant,
        assistantText,
      };
    });
  }, [runs, messages, streamingDeltas]);

  const lastCompletedReply = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const t = turns[i]!;
      if (t.run.status === "completed" && t.assistantText.trim()) {
        return t.assistantText.trim();
      }
    }
    return null;
  }, [turns]);

  // Report per-tab metadata to extension for tab label, icon slot, and status dot
  useEffect(() => {
    onReportMeta(tabKey, {
      channelId: boundChannelId,
      title: boundChannel?.title ?? null,
      agentId: selectedAgent?.id ?? null,
      isRunning: Boolean(runningRun || sending),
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
    pendingApprovals.length,
    lastCompletedReply,
  ]);

  useEffect(() => () => {
    onReportMeta(tabKey, null);
  }, [tabKey, onReportMeta]);

  // Auto-scroll stream when pinned to bottom
  const scrollTrigger = `${turns.length}:${turns[turns.length - 1]?.assistantText.length ?? 0}:${runningRun?.phase ?? ""}`;
  useEffect(() => {
    if (!open || !active || !pinnedToBottomRef.current) return;
    const el = streamRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
  }, [open, active, scrollTrigger]);

  // Auto-resize composer textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "0px";
    const nextHeight = Math.min(148, Math.max(38, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [draft]);

  // Focus composer when tab becomes active and empty
  useEffect(() => {
    if (!open || !active) return;
    if (turns.length === 0) {
      const raf = requestAnimationFrame(() => textareaRef.current?.focus());
      return () => cancelAnimationFrame(raf);
    }
  }, [open, active, boundChannelId]);

  const handleStreamScroll = () => {
    const el = streamRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedToBottomRef.current = distanceFromBottom <= 48;
  };

  const handleSelectPartner = useCallback(async (nextAgent: AgentProfile) => {
    setPartnerMenuOpen(false);
    setSelectedAgentId(nextAgent.id);
    if (!boundChannelId) return;
    try {
      const updated = await invoke<Channel>("agent_workspace_rpc", {
        method: "channel_update",
        args: { id: boundChannelId, primaryAgentId: nextAgent.id },
      });
      onUpsertChannel(updated);
    } catch (failure) {
      setError(errorText(failure, tr("切换伙伴失败。", "Failed to switch partner.")));
    }
  }, [boundChannelId, onUpsertChannel, tr]);

  const handleStartFresh = useCallback(() => {
    setHistoryMenuOpen(false);
    setPartnerMenuOpen(false);
    setError("");
    setDraft("");
    onBindChannel(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [onBindChannel]);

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
    toggleHistory: () => {},
    startFresh: () => {},
    resetSession: () => {},
    escape: () => false,
  });
  actionsRef.current = {
    toggleHistory: () => {
      setPartnerMenuOpen(false);
      setHistoryMenuOpen((prev) => {
        if (!prev) onRefreshChannels();
        return !prev;
      });
    },
    startFresh: handleStartFresh,
    resetSession: () => { void handleResetSession(); },
    escape: () => {
      if (partnerMenuOpen) {
        setPartnerMenuOpen(false);
        return true;
      }
      if (historyMenuOpen) {
        setHistoryMenuOpen(false);
        return true;
      }
      return false;
    },
  };

  useEffect(() => {
    onRegisterHandle(tabKey, {
      toggleHistory: () => actionsRef.current.toggleHistory(),
      startFresh: () => actionsRef.current.startFresh(),
      resetSession: () => actionsRef.current.resetSession(),
      escape: () => actionsRef.current.escape(),
    });
    return () => onRegisterHandle(tabKey, null);
  }, [tabKey, onRegisterHandle]);

  const sendText = useCallback(async (rawText: string) => {
    const text = rawText.trim();
    if (!text || sending || runningRun) return;
    if (!selectedAgent) {
      setError(tr("当前工作区暂无可用伙伴。", "No active partner available."));
      return;
    }
    setError("");
    setSending(true);
    pinnedToBottomRef.current = true;
    try {
      let targetChannelId = boundChannelId;
      if (!targetChannelId) {
        const title = deriveSideChatTitleLocal(text, tr("侧边聊天", "Side Chat"));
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
      setDraft("");
      await invoke("agent_send", {
        request: {
          requestId: crypto.randomUUID(),
          text,
          attachments: [],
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
    boundChannelId,
    matterOrgId,
    matterId,
    matterWorkspacePath,
    onUpsertChannel,
    onBindChannel,
    loadSnapshot,
    tr,
  ]);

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

  const handleToggleRunLogs = useCallback(async (runId: string) => {
    const existing = expandedLogs[runId];
    if (existing?.open) {
      setExpandedLogs((prev) => ({ ...prev, [runId]: { ...existing, open: false } }));
      return;
    }
    if (existing && existing.lines.length > 0) {
      setExpandedLogs((prev) => ({ ...prev, [runId]: { ...existing, open: true } }));
      return;
    }
    setExpandedLogs((prev) => ({ ...prev, [runId]: { open: true, loading: true, lines: [] } }));
    try {
      const res = await invoke<{ logs?: Array<{ text?: string; stream?: string }> } | Array<{ text?: string }>>(
        "agent_workspace_rpc",
        { method: "run_logs", args: { runId, limit: 120 } },
      );
      const list = Array.isArray(res) ? res : (res?.logs ?? []);
      const lines = list
        .map((entry) => (typeof entry?.text === "string" ? entry.text.trimEnd() : ""))
        .filter(Boolean);
      setExpandedLogs((prev) => ({ ...prev, [runId]: { open: true, loading: false, lines } }));
    } catch (failure) {
      setExpandedLogs((prev) => ({
        ...prev,
        [runId]: {
          open: true,
          loading: false,
          lines: [],
          error: errorText(failure, tr("无法读取执行日志。", "Failed to load run logs.")),
        },
      }));
    }
  }, [expandedLogs, tr]);

  const handleCopyText = useCallback((msgId: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedMsgId(msgId);
      window.setTimeout(() => setCopiedMsgId((curr) => (curr === msgId ? null : curr)), 1600);
    }).catch(() => {});
  }, []);

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (ime.shouldIgnoreKeyDown(e)) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void sendText(draft);
    }
  };

  const quickStarters = useMemo(() => [
    tr("梳理当前任务进展与潜在风险", "Summarize current task progress & risks"),
    tr("帮我检查当前工作区改动", "Inspect current workspace changes"),
    tr("讨论一下更优的实现方案", "Brainstorm a better approach"),
  ], [tr]);

  const elapsedSeconds = runningRun ? Math.max(0, Math.floor((Date.now() - runningRun.createdAt) / 1000)) : 0;
  void elapsedTick;

  return (
    <div className="pp-sidechat-pane" onClick={() => {
      if (partnerMenuOpen) setPartnerMenuOpen(false);
      if (historyMenuOpen) setHistoryMenuOpen(false);
    }}>
      {/* Top context bar: partner picker + attached task context + history */}
      <div className="pp-sidechat-bar">
        <div className="pp-sidechat-bar-left" onClick={(e) => e.stopPropagation()}>
          {selectedAgent && (
            <div className="pp-sidechat-popover-anchor">
              <button
                type="button"
                className="pp-sidechat-partner-btn"
                aria-expanded={partnerMenuOpen}
                onClick={() => {
                  setHistoryMenuOpen(false);
                  setPartnerMenuOpen((v) => !v);
                }}
              >
                <PartnerAvatar agent={selectedAgent} size="xs" animated={false} />
                <span className="pp-sidechat-partner-name">{selectedAgent.name}</span>
                <ChevronDownMiniGlyph />
              </button>
              {partnerMenuOpen && (
                <div className="pp-sidechat-popover" role="menu" aria-label={tr("切换侧边聊天伙伴", "Switch side chat partner")}>
                  <div className="pp-sidechat-popover-head">{tr("选择对话伙伴", "Choose partner")}</div>
                  <div className="pp-sidechat-popover-list">
                    {activeAgents.map((agent) => {
                      const isCurrent = agent.id === selectedAgent.id;
                      const isOwner = agent.id === ownerAgentId;
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={isCurrent}
                          className="pp-sidechat-popover-item"
                          data-active={isCurrent || undefined}
                          onClick={() => { void handleSelectPartner(agent); }}
                        >
                          <PartnerAvatar agent={agent} size="xs" animated={false} />
                          <span className="pp-sidechat-popover-copy">
                            <strong>{agent.name}</strong>
                            <small>{agent.roleTitle || agent.description || tr("伙伴", "Partner")}</small>
                          </span>
                          {isOwner && (
                            <span className="pp-sidechat-owner-tag">{tr("主任务", "Owner")}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          <Tooltip
            content={[
              matterTitle ? `${tr("关联主任务", "Linked task")}: ${matterTitle}` : "",
              matterProjectName ? `${tr("项目", "Project")}: ${matterProjectName}` : "",
              matterWorkspacePath ? `${tr("目录", "Workspace")}: ${matterWorkspacePath}` : "",
            ].filter(Boolean).join("\n")}
            placement="down"
            renderAnchor={(props) => (
              <span {...props} className="pp-sidechat-context-pill">
                <span className="pp-sidechat-context-dot" aria-hidden="true" />
                <span>{matterProjectName || tr("已关联主任务", "Task linked")}</span>
              </span>
            )}
          />
        </div>

        <div className="pp-sidechat-bar-right" onClick={(e) => e.stopPropagation()}>
          <div className="pp-sidechat-popover-anchor">
            <Tooltip content={tr("本任务的侧边聊天历史", "Side chat history for this task")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pp-sidechat-mini-btn"
                data-active={historyMenuOpen || undefined}
                onClick={() => actionsRef.current.toggleHistory()}
              >
                <HistoryClockGlyph />
                {channels.length > 0 && <span className="pp-sidechat-mini-count">{channels.length}</span>}
              </button>
            )} />
            {historyMenuOpen && (
              <div className="pp-sidechat-popover pp-sidechat-popover-right" role="menu">
                <div className="pp-sidechat-popover-head">
                  <span>{tr("本任务侧边聊天", "Task side chats")}</span>
                  <button
                    type="button"
                    className="pp-sidechat-popover-new"
                    onClick={handleStartFresh}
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
                      const chAgent = ch.primaryAgentId ? agentsById.get(ch.primaryAgentId) : undefined;
                      const isCurrent = ch.id === boundChannelId;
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
                              setHistoryMenuOpen(false);
                              onBindChannel(ch.id, ch.title);
                            }}
                          >
                            {chAgent && <PartnerAvatar agent={chAgent} size="xs" animated={false} />}
                            <span className="pp-sidechat-popover-copy">
                              <strong>{ch.title}</strong>
                              <small>
                                {[chAgent?.name, formatRelativeDay(ch.lastActivityAt)].filter(Boolean).join(" · ")}
                              </small>
                            </span>
                          </button>
                          <button
                            type="button"
                            className="pp-sidechat-history-del"
                            aria-label={tr("归档 {title}", "Archive {title}", { title: ch.title })}
                            title={tr("移除", "Archive")}
                            onClick={() => { void handleArchiveChannel(ch.id); }}
                          >
                            ×
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {boundChannelId && (
            <Tooltip content={tr("开启新的侧边聊天", "Start a new side chat")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="pp-sidechat-mini-btn"
                aria-label={tr("开启新的侧边聊天", "Start a new side chat")}
                onClick={handleStartFresh}
              >
                <NewSideChatGlyph />
              </button>
            )} />
          )}
        </div>
      </div>

      {/* Stream body */}
      <div ref={streamRef} className="pp-sidechat-stream" onScroll={handleStreamScroll}>
        {loadingSnapshot && turns.length === 0 ? (
          <div className="pp-sidechat-empty">
            <span className="pp-sidechat-loading-hint">{tr("正在加载对话…", "Loading side chat…")}</span>
          </div>
        ) : turns.length === 0 ? (
          <div className="pp-sidechat-empty">
            {selectedAgent && (
              <div className="pp-sidechat-empty-avatar">
                <PartnerAvatar agent={selectedAgent} size="md" animated={false} />
              </div>
            )}
            <div className="pp-sidechat-empty-title">
              {selectedAgent
                ? tr("与 {name} 侧边讨论", "Side chat with {name}", { name: selectedAgent.name })
                : tr("侧边聊天", "Side Chat")}
            </div>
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
                  onClick={() => { void sendText(starter); }}
                >
                  {starter}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="pp-sidechat-turns">
            {turns.map(({ run, userMsg, assistantMsg, assistantText }) => {
              const runAgent = (run.agentId ? agentsById.get(run.agentId) : undefined) ?? selectedAgent;
              const isRunActive = run.status === "running";
              const isRunFailed = run.status === "failed";
              const isRunStopped = run.status === "stopped";
              const logState = expandedLogs[run.id];
              const copyKey = assistantMsg?.id ?? run.id;

              return (
                <div key={run.id} className="pp-sidechat-turn">
                  {userMsg && (
                    <div className="pp-sidechat-user-row">
                      <div className="pp-sidechat-user-bubble" data-keyline-selectable="">
                        {userMsg.text}
                      </div>
                    </div>
                  )}

                  <div className="pp-sidechat-assistant-row">
                    <div className="pp-sidechat-assistant-head">
                      {runAgent && <PartnerAvatar agent={runAgent} size="xs" animated={false} />}
                      <span className="pp-sidechat-assistant-name">
                        {runAgent?.name ?? tr("伙伴", "Partner")}
                      </span>
                      {isRunActive && (
                        <span className="pp-sidechat-run-pill" data-state="running">
                          {run.phase === "tool"
                            ? tr("调用工具中", "Running tool")
                            : tr("思考中", "Thinking")}
                          {elapsedSeconds > 0 ? ` · ${elapsedSeconds}s` : ""}
                        </span>
                      )}
                      {isRunStopped && (
                        <span className="pp-sidechat-run-pill" data-state="stopped">
                          {tr("已停止", "Stopped")}
                        </span>
                      )}
                    </div>

                    {assistantText ? (
                      <div className="pp-sidechat-assistant-body" data-keyline-selectable="">
                        <AgentMarkdown
                          text={assistantText}
                          incomplete={isRunActive}
                          onOpenLink={onOpenLink}
                        />
                      </div>
                    ) : isRunActive ? (
                      <div className="pp-sidechat-thinking-placeholder">
                        <span className="pp-sidechat-pulse-dot" aria-hidden="true" />
                        <span>{tr("正在结合当前任务上下文思考…", "Thinking with task context…")}</span>
                      </div>
                    ) : null}

                    {isRunFailed && (
                      <div className="pp-sidechat-run-error" role="alert">
                        <span>{run.error || tr("本轮执行失败。", "Turn failed.")}</span>
                        {userMsg?.text && (
                          <button
                            type="button"
                            className="pp-sidechat-retry-btn"
                            onClick={() => { void sendText(userMsg.text); }}
                          >
                            {tr("重试", "Retry")}
                          </button>
                        )}
                      </div>
                    )}

                    {logState?.open && (
                      <div className="pp-sidechat-logs">
                        {logState.loading ? (
                          <div className="pp-sidechat-logs-hint">{tr("读取执行日志中…", "Loading execution logs…")}</div>
                        ) : logState.error ? (
                          <div className="pp-sidechat-logs-hint">{logState.error}</div>
                        ) : logState.lines.length === 0 ? (
                          <div className="pp-sidechat-logs-hint">{tr("本轮无额外工具日志。", "No tool logs for this turn.")}</div>
                        ) : (
                          <pre className="pp-sidechat-logs-pre">{logState.lines.slice(-60).join("\n")}</pre>
                        )}
                      </div>
                    )}

                    {!isRunActive && (assistantText.trim() || run.status === "completed") && (
                      <div className="pp-sidechat-msg-actions">
                        {assistantText.trim() && (
                          <>
                            <button
                              type="button"
                              className="pp-sidechat-action-btn"
                              onClick={() => {
                                onReferenceToMainTask(
                                  formatReferenceQuote(runAgent?.name ?? tr("伙伴", "Partner"), assistantText),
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
                                    text: assistantText.trim(),
                                    projectId: matterProjectId ?? undefined,
                                    sourceMatterId: matterId,
                                  });
                                }}
                              >
                                {tr("转为新任务", "New Task")}
                              </button>
                            )}
                            <button
                              type="button"
                              className="pp-sidechat-action-btn"
                              onClick={() => handleCopyText(copyKey, assistantText)}
                            >
                              {copiedMsgId === copyKey ? tr("已复制", "Copied") : tr("复制", "Copy")}
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="pp-sidechat-action-btn pp-sidechat-action-muted"
                          onClick={() => { void handleToggleRunLogs(run.id); }}
                        >
                          {logState?.open ? tr("收起过程", "Hide trace") : tr("查看过程", "Trace")}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Inline error & pending approvals */}
      {error && (
        <div className="pp-sidechat-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError("")} aria-label={tr("关闭提示", "Dismiss")}>×</button>
        </div>
      )}

      {pendingApprovals.length > 0 && (
        <ComposerApprovalDock
          className="pp-sidechat-approval-dock"
          approvals={pendingApprovals}
          agentsById={new Map(agentsById)}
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
          showAgentBadge
        />
      )}

      {/* Compact multiline composer */}
      <div className="pp-sidechat-composer-wrap">
        <div className="pp-sidechat-composer">
          <textarea
            ref={textareaRef}
            className="pp-sidechat-textarea"
            rows={1}
            value={draft}
            placeholder={selectedAgent
              ? tr("向 {name} 提问，或围绕当前任务展开讨论…", "Ask {name} anything about this task…", { name: selectedAgent.name })
              : tr("围绕当前任务随时提问或讨论…", "Ask anything about this task…")}
            onChange={(e) => setDraft(e.target.value)}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onBlur={ime.onBlur}
            onKeyDown={handleKeyDown}
          />
          <div className="pp-sidechat-composer-foot">
            <span className="pp-sidechat-composer-hint">
              {tr("Enter 发送 · Shift+Enter 换行", "Enter to send · Shift+Enter for newline")}
            </span>
            {runningRun ? (
              <button
                type="button"
                className="pp-sidechat-send-btn pp-sidechat-stop-btn"
                disabled={stopping}
                aria-label={tr("停止生成", "Stop")}
                title={tr("停止生成", "Stop")}
                onClick={() => { void handleStop(); }}
              >
                <StopSquareGlyph />
              </button>
            ) : (
              <button
                type="button"
                className="pp-sidechat-send-btn"
                disabled={sending || !draft.trim() || !selectedAgent}
                aria-label={tr("发送", "Send")}
                title={tr("发送", "Send")}
                onClick={() => { void sendText(draft); }}
              >
                <SendArrowGlyph />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function useTaskSideChatExtension(options: UseTaskSideChatExtensionOptions): {
  extension: ConversationSidebarExtension | null;
  channels: readonly Channel[];
  refreshChannels: () => void;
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
    onOpenLink,
    onResolveApproval,
    onBindSideChatTab,
    onReferenceToMainTask,
    onCreateNewTask,
  } = options;
  const { tr } = useI18n();

  const [channels, setChannels] = useState<Channel[]>([]);
  const [tabMetaById, setTabMetaById] = useState<Record<string, SideChatTabRuntimeMeta>>({});
  const handlesRef = useRef<Map<string, SideChatTabActionHandle>>(new Map());

  const activeAgents = useMemo(
    () => agents.filter((a) => !a.archived && (!matterOrgId || !a.orgId || a.orgId === matterOrgId)),
    [agents, matterOrgId],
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
      renderTabIcon: (tab) => {
        const meta = tabMetaById[tab.id];
        const ch = tab.sideChatChannelId ? channelsById.get(tab.sideChatChannelId) : undefined;
        const agentId = meta?.agentId ?? ch?.primaryAgentId ?? null;
        const agent = agentId ? agentsById.get(agentId) : undefined;
        if (!agent) return null;
        return <PartnerAvatar agent={agent} size="xs" animated={false} />;
      },
      resolveTabStatusDot: (tab) => {
        const meta = tabMetaById[tab.id];
        if (!meta) return undefined;
        if (meta.pendingApprovalCount > 0) {
          return { tone: "warn", label: tr("侧边聊天等待确认", "Side chat needs confirmation") };
        }
        if (meta.isRunning) {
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
      onTabEscape: (tab) => handlesRef.current.get(tab.id)?.escape() ?? false,
      onEscape: () => handlesRef.current.get("default")?.escape() ?? false,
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
            agentsById={agentsById}
            channels={channels}
            onUpsertChannel={handleUpsertChannel}
            onRemoveChannel={handleRemoveChannel}
            onRefreshChannels={refreshChannels}
            onBindChannel={(channelId, title) => {
              if (tab) {
                onBindSideChatTab?.(tab.id, channelId, title);
              }
            }}
            onReportMeta={handleReportMeta}
            onRegisterHandle={handleRegisterHandle}
            onOpenLink={onOpenLink}
            onResolveApproval={onResolveApproval}
            onReferenceToMainTask={onReferenceToMainTask}
            onCreateNewTask={onCreateNewTask}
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
    channels,
    channelsById,
    tabMetaById,
    handleUpsertChannel,
    handleRemoveChannel,
    refreshChannels,
    onBindSideChatTab,
    handleReportMeta,
    handleRegisterHandle,
    onOpenLink,
    onResolveApproval,
    onReferenceToMainTask,
    onCreateNewTask,
    tr,
  ]);

  return {
    extension,
    channels,
    refreshChannels,
  };
}
