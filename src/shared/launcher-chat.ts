import type { AgentProfile, Channel, ConversationMessage, LiveRunSummary, Run, Snapshot } from "../../packages/agent/protocol.ts";
import { findCanonicalDirectChannel, isPrimaryDirectChannel } from "../panels/chat-channel-model.ts";

export interface LauncherChatTurn {
  runId: string;
  userMessage?: ConversationMessage;
  assistantMessage?: ConversationMessage;
  status: Run["status"];
  phase?: Run["phase"];
  error?: string;
  activeToolLabel?: string;
  createdAt: number;
  updatedAt: number;
  agentId?: string;
}

export interface LauncherUnreadPartner {
  agent: AgentProfile;
  channel: Channel;
  running: boolean;
  unread: boolean;
  activityAt: number;
}

export interface LauncherConversationTarget {
  agent: AgentProfile | null;
  channel: Channel | null;
  shouldAutoExpand: boolean;
  reason: "selected" | "running" | "unread" | "default" | "none";
  otherUnreadPartners: LauncherUnreadPartner[];
}

export function hasUnreadChannelReply(
  channel?: Pick<Channel, "lastReplyAt" | "lastViewedAt"> | null,
): boolean {
  return Boolean(channel?.lastReplyAt && channel.lastReplyAt > (channel.lastViewedAt ?? 0));
}

export function findActiveChatRunForChannel(
  liveRuns: readonly LiveRunSummary[] | undefined,
  channelId: string | undefined,
): LiveRunSummary | undefined {
  if (!channelId || !liveRuns?.length) return undefined;
  return liveRuns.find((run) => run.kind === "chat" && run.channelId === channelId);
}

/**
 * Picks which partner & canonical direct channel Launcher should target:
 * - Explicit user selection (`@` / avatar picker) always wins.
 * - On fresh open without explicit selection:
 *   1. Default partner if its direct channel has a live chat run or unread reply (auto-expands).
 *   2. Otherwise, the most recently active non-default partner with a live chat run or unread reply (auto-expands).
 *   3. Otherwise, default partner in clean single-line idle state (`shouldAutoExpand: false`).
 */
export function resolveLauncherConversationTarget(params: {
  activeAgents: readonly AgentProfile[];
  channels: readonly Channel[];
  defaultAgent: AgentProfile | null;
  liveRuns?: readonly LiveRunSummary[];
  selectedAgentId?: string;
}): LauncherConversationTarget {
  const { activeAgents, channels, defaultAgent, liveRuns, selectedAgentId } = params;
  const agentsById = new Map(activeAgents.map((a) => [a.id, a]));

  const activeEntries: LauncherUnreadPartner[] = [];
  for (const agent of activeAgents) {
    const channel = findCanonicalDirectChannel(channels, agent.id);
    if (!channel || !isPrimaryDirectChannel(channel)) continue;
    const liveRun = findActiveChatRunForChannel(liveRuns, channel.id);
    const running = Boolean(liveRun);
    const unread = hasUnreadChannelReply(channel);
    if (running || unread) {
      activeEntries.push({
        agent,
        channel,
        running,
        unread,
        activityAt: Math.max(liveRun?.startedAt ?? 0, channel.lastReplyAt ?? 0, channel.lastActivityAt ?? 0),
      });
    }
  }
  activeEntries.sort((a, b) => Number(b.running) - Number(a.running) || b.activityAt - a.activityAt);

  if (selectedAgentId) {
    const selected = agentsById.get(selectedAgentId) ?? null;
    if (selected) {
      const channel = findCanonicalDirectChannel(channels, selected.id) ?? null;
      const running = Boolean(channel && findActiveChatRunForChannel(liveRuns, channel.id));
      const unread = hasUnreadChannelReply(channel);
      return {
        agent: selected,
        channel,
        shouldAutoExpand: running || unread,
        reason: "selected",
        otherUnreadPartners: activeEntries.filter((entry) => entry.agent.id !== selected.id),
      };
    }
  }

  if (defaultAgent) {
    const defaultEntry = activeEntries.find((entry) => entry.agent.id === defaultAgent.id);
    if (defaultEntry) {
      return {
        agent: defaultEntry.agent,
        channel: defaultEntry.channel,
        shouldAutoExpand: true,
        reason: defaultEntry.running ? "running" : "unread",
        otherUnreadPartners: activeEntries.filter((entry) => entry.agent.id !== defaultAgent.id),
      };
    }
  }

  if (activeEntries.length > 0) {
    const top = activeEntries[0]!;
    return {
      agent: top.agent,
      channel: top.channel,
      shouldAutoExpand: true,
      reason: top.running ? "running" : "unread",
      otherUnreadPartners: activeEntries.slice(1),
    };
  }

  if (!defaultAgent) {
    return {
      agent: null,
      channel: null,
      shouldAutoExpand: false,
      reason: "none",
      otherUnreadPartners: [],
    };
  }

  return {
    agent: defaultAgent,
    channel: findCanonicalDirectChannel(channels, defaultAgent.id) ?? null,
    shouldAutoExpand: false,
    reason: "default",
    otherUnreadPartners: [],
  };
}

/**
 * Extracts compact display turns for Launcher's inline partner conversation canvas.
 * - Includes turns whose run ID is in `pinnedRunIds` (sent during this Launcher session),
 *   turns currently running, and turns with replies newer than `unreadBaselineAt`.
 * - Falls back to the latest turn when `includeLatestFallback` is true (e.g., unread flag set).
 */
export function extractLauncherChatTurns(
  snapshot: Pick<Snapshot, "messages" | "runs"> | null | undefined,
  options: {
    unreadBaselineAt?: number;
    pinnedRunIds?: ReadonlySet<string>;
    includeLatestFallback?: boolean;
    maxTurns?: number;
  } = {},
): LauncherChatTurn[] {
  if (!snapshot || !snapshot.runs.length) return [];
  const maxTurns = options.maxTurns ?? 3;
  const baseline = options.unreadBaselineAt ?? 0;
  const pinned = options.pinnedRunIds;

  const userByRun = new Map<string, ConversationMessage>();
  const assistantByRun = new Map<string, ConversationMessage>();

  for (const msg of snapshot.messages) {
    if (msg.role === "user") {
      userByRun.set(msg.runId, msg);
    } else if (msg.role === "assistant") {
      assistantByRun.set(msg.runId, msg);
    }
  }

  const allTurns: LauncherChatTurn[] = snapshot.runs.map((run) => {
    const userMessage = userByRun.get(run.id);
    const existingAssistant = assistantByRun.get(run.id);
    const assistantMessage = existingAssistant
      ?? (run.draftText
        ? {
            id: `draft:${run.id}`,
            runId: run.id,
            role: "assistant" as const,
            text: run.draftText,
            attachments: [],
            createdAt: run.updatedAt,
            ...(run.channelId ? { channelId: run.channelId } : {}),
            senderType: "agent" as const,
            ...(run.agentId ? { senderAgentId: run.agentId } : {}),
          }
        : undefined);
    const runningTool = [...(run.tools ?? [])].reverse().find((tool) => tool.status === "running");
    const activeToolLabel = runningTool ? (runningTool.label || runningTool.name) : undefined;
    return {
      runId: run.id,
      ...(userMessage ? { userMessage } : {}),
      ...(assistantMessage ? { assistantMessage } : {}),
      status: run.status,
      ...(run.phase ? { phase: run.phase } : {}),
      ...(run.error ? { error: run.error } : {}),
      ...(activeToolLabel ? { activeToolLabel } : {}),
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      ...(run.agentId ? { agentId: run.agentId } : {}),
    };
  });

  const matching = allTurns.filter((turn) => {
    if (pinned?.has(turn.runId)) return true;
    if (turn.status === "running") return true;
    if (turn.status !== "stopped" && turn.updatedAt > baseline) return true;
    return false;
  });

  if (matching.length > 0) {
    return matching.slice(-maxTurns);
  }
  if (options.includeLatestFallback && allTurns.length > 0) {
    return allTurns.slice(-1);
  }
  return [];
}

/**
 * Computes the read watermark timestamp to send to `channel_mark_viewed` so in-flight
 * newer replies are never accidentally swallowed.
 */
export function computeChannelViewedWatermark(params: {
  channel?: Pick<Channel, "lastReplyAt"> | null;
  turns?: readonly Pick<LauncherChatTurn, "status" | "updatedAt">[];
  now?: number;
}): number | null {
  const completedTurns = (params.turns ?? []).filter((t) => t.status !== "running");
  const latestTurnAt = completedTurns.reduce((max, t) => Math.max(max, t.updatedAt), 0);
  const channelReplyAt = params.channel?.lastReplyAt ?? 0;
  const watermark = Math.max(latestTurnAt, channelReplyAt);
  if (watermark > 0) return watermark;
  return params.now ?? null;
}

/**
 * Decides whether dismissing/hiding Launcher should mark the currently shown channel as read.
 * Prevents swallowing unread messages when the user immediately hijacked into local app search.
 */
export function shouldMarkChannelReadOnDismiss(params: {
  hasDisplayedCanvas: boolean;
  isRunning: boolean;
  coveredByLocalDrawer: boolean;
  explicitDismiss: boolean;
  visibleDurationMs: number;
  minAutoReadMs?: number;
}): boolean {
  if (!params.hasDisplayedCanvas || params.isRunning || params.coveredByLocalDrawer) {
    return false;
  }
  if (params.explicitDismiss) return true;
  return params.visibleDurationMs >= (params.minAutoReadMs ?? 900);
}

export function parseKeylineDeepLinkTarget(href: string): Record<string, unknown> | null {
  const trimmed = href.trim();
  if (!trimmed.toLowerCase().startsWith("keyline://")) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const segment = decodeURIComponent(parsed.pathname.replace(/^\/+/, "")).trim();
    if (host === "task" && segment && segment !== "new") {
      return { section: "tasks", taskId: segment };
    }
    if (host === "inbox") {
      return { section: "inbox" };
    }
    if (host === "agent" && segment) {
      return { section: "chat", agentId: segment };
    }
    if (host === "tool" && segment) {
      return { toolId: segment };
    }
    if (host === "doc" && segment) {
      return { section: "tasks", docId: segment };
    }
  } catch {
    return null;
  }
  return null;
}

export function replyHasTaskLink(text: string | undefined): boolean {
  return Boolean(text && /keyline:\/\/task\/[^\s)]+/i.test(text));
}
