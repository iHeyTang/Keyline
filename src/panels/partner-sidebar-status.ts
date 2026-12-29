import type {
  ActiveAsyncCommandSummary,
  ActiveAsyncSubagentSummary,
  ActiveWakeupWatchSummary,
  LiveRunSummary,
  Run,
  RunPhase,
} from "../../packages/agent/protocol.ts";
import type { PartnerCompanionScene } from "./mofli-partner";
import { tr } from "../shared/i18n.ts";
import { isSideChatChannelId } from "../shared/approval-presentation.ts";

export function formatLiveChatPhaseLabel(phase?: RunPhase): string {
  if (phase === "answer") return tr("输出中", "Responding");
  if (phase === "tool") return tr("调用中", "Using tools");
  if (phase === "thinking") return tr("思考中", "Thinking");
  return tr("回复中", "Replying");
}

export function chatPhaseToAvatarScene(phase?: RunPhase): PartnerCompanionScene {
  if (phase === "answer") return "responding";
  if (phase === "tool") return "tooling";
  return "thinking";
}

/**
 * Merge workspace-wide `bundle.liveRuns` with the currently viewed channel's zero-latency
 * `snapshot.runs` so foreground chat starts, phase shifts, and completions appear immediately
 * without waiting for the throttled bundle refresh (and never leave stale ghost badges).
 */
export function reconcileEffectiveLiveRuns(params: {
  liveRuns?: readonly LiveRunSummary[];
  snapshotChannelId?: string;
  snapshotRuns?: readonly Run[];
  fallbackAgentId?: string;
}): LiveRunSummary[] {
  const snapshotChannelId = params.snapshotChannelId;
  const snapshotRuns = params.snapshotRuns ?? [];
  const snapshotRunById = new Map(snapshotRuns.map((r) => [r.id, r]));

  const out: LiveRunSummary[] = [];
  const seen = new Set<string>();

  for (const run of params.liveRuns ?? []) {
    const snap = snapshotRunById.get(run.id);
    if (snap && snap.status !== "running") {
      // Snapshot already observed terminal status for this run; drop stale liveRuns entry immediately
      continue;
    }
    if (seen.has(run.id)) continue;
    seen.add(run.id);
    out.push(
      snap && snap.phase && snap.phase !== run.phase
        ? { ...run, phase: snap.phase }
        : run,
    );
  }

  for (const snap of snapshotRuns) {
    if (snap.status !== "running") continue;
    if (seen.has(snap.id)) continue;
    const chId = snap.channelId ?? snapshotChannelId;
    const agId = snap.agentId ?? params.fallbackAgentId;
    if (!chId || !agId) continue;
    seen.add(snap.id);
    out.push({
      id: snap.id,
      channelId: chId,
      agentId: agId,
      phase: snap.phase ?? "thinking",
      kind: snap.backgroundTaskId ? "task" : "chat",
      ...(snap.backgroundTaskId ? { backgroundTaskId: snap.backgroundTaskId } : {}),
      startedAt: snap.createdAt,
    });
  }

  return out;
}

export function resolveChannelLiveChatRun(
  channelId: string | undefined,
  liveRuns: readonly LiveRunSummary[],
): LiveRunSummary | undefined {
  if (!channelId) return undefined;
  return liveRuns.find((r) => r.kind === "chat" && r.channelId === channelId);
}

export function reconcileEffectiveActiveAsyncCommands(params: {
  bundleCommands?: readonly ActiveAsyncCommandSummary[];
  snapshotChannelId?: string;
  snapshotCommands?: readonly ActiveAsyncCommandSummary[];
}): ActiveAsyncCommandSummary[] {
  const snapshotChannelId = params.snapshotChannelId;
  const snapshotCommands = params.snapshotCommands;
  const out: ActiveAsyncCommandSummary[] = [];
  const seen = new Set<string>();

  if (snapshotChannelId && snapshotCommands !== undefined) {
    for (const cmd of snapshotCommands) {
      if (seen.has(cmd.jobId)) continue;
      seen.add(cmd.jobId);
      out.push(cmd);
    }
    for (const cmd of params.bundleCommands ?? []) {
      if (cmd.channelId === snapshotChannelId) continue;
      if (seen.has(cmd.jobId)) continue;
      seen.add(cmd.jobId);
      out.push(cmd);
    }
  } else {
    for (const cmd of params.bundleCommands ?? []) {
      if (seen.has(cmd.jobId)) continue;
      seen.add(cmd.jobId);
      out.push(cmd);
    }
  }

  return out.sort((a, b) => a.startedAt - b.startedAt);
}

export function reconcileEffectiveActiveAsyncSubagents(params: {
  bundleSubagents?: readonly ActiveAsyncSubagentSummary[];
  snapshotChannelId?: string;
  snapshotSubagents?: readonly ActiveAsyncSubagentSummary[];
}): ActiveAsyncSubagentSummary[] {
  const snapshotChannelId = params.snapshotChannelId;
  const snapshotSubagents = params.snapshotSubagents;
  const out: ActiveAsyncSubagentSummary[] = [];
  const seen = new Set<string>();

  if (snapshotChannelId && snapshotSubagents !== undefined) {
    for (const sub of snapshotSubagents) {
      if (seen.has(sub.jobId)) continue;
      seen.add(sub.jobId);
      out.push(sub);
    }
    for (const sub of params.bundleSubagents ?? []) {
      if (sub.channelId === snapshotChannelId) continue;
      if (seen.has(sub.jobId)) continue;
      seen.add(sub.jobId);
      out.push(sub);
    }
  } else {
    for (const sub of params.bundleSubagents ?? []) {
      if (seen.has(sub.jobId)) continue;
      seen.add(sub.jobId);
      out.push(sub);
    }
  }

  return out.sort((a, b) => a.startedAt - b.startedAt);
}

export function reconcileEffectiveActiveWakeupWatches(params: {
  bundleWatches?: readonly ActiveWakeupWatchSummary[];
  snapshotChannelId?: string;
  snapshotWatches?: readonly ActiveWakeupWatchSummary[];
}): ActiveWakeupWatchSummary[] {
  const snapshotChannelId = params.snapshotChannelId;
  const snapshotWatches = params.snapshotWatches;
  const out: ActiveWakeupWatchSummary[] = [];
  const seen = new Set<string>();

  if (snapshotChannelId && snapshotWatches !== undefined) {
    for (const w of snapshotWatches) {
      if (w.status !== "active" || seen.has(w.watchId)) continue;
      seen.add(w.watchId);
      out.push(w);
    }
    for (const w of params.bundleWatches ?? []) {
      if (w.status !== "active") continue;
      if (w.channelId === snapshotChannelId) continue;
      if (seen.has(w.watchId)) continue;
      seen.add(w.watchId);
      out.push(w);
    }
  } else {
    for (const w of params.bundleWatches ?? []) {
      if (w.status !== "active" || seen.has(w.watchId)) continue;
      seen.add(w.watchId);
      out.push(w);
    }
  }

  return out.sort((a, b) => a.createdAt - b.createdAt);
}

export interface PartnerRowLiveStatus {
  chatRun?: LiveRunSummary;
  taskRunCount: number;
  asyncCommandCount: number;
  isBusy: boolean;
  avatarScene: PartnerCompanionScene;
  badgeKind: "approval" | "chat" | "async" | "task" | null;
  badgeLabel: string;
}

export function resolvePartnerRowLiveStatus(params: {
  agentId: string;
  directChannelId?: string;
  collapsedExternalChannelIds?: readonly string[];
  liveRuns: readonly LiveRunSummary[];
  activeAsyncCommands?: readonly ActiveAsyncCommandSummary[];
  activeAsyncSubagents?: readonly ActiveAsyncSubagentSummary[];
  fallbackActiveCount?: number;
  pendingApprovalCount?: number;
}): PartnerRowLiveStatus {
  const {
    agentId,
    directChannelId,
    collapsedExternalChannelIds = [],
    liveRuns,
    activeAsyncCommands = [],
    activeAsyncSubagents = [],
    fallbackActiveCount = 0,
    pendingApprovalCount = 0,
  } = params;

  const directChatRun = directChannelId
    ? liveRuns.find((r) => r.kind === "chat" && r.channelId === directChannelId)
    : undefined;
  const collapsedSet = collapsedExternalChannelIds.length > 0 ? new Set(collapsedExternalChannelIds) : null;
  const collapsedExtChatRun = !directChatRun && collapsedSet
    ? liveRuns.find((r) => r.kind === "chat" && collapsedSet.has(r.channelId))
    : undefined;
  const anyAgentChatRun = directChatRun
    ?? collapsedExtChatRun
    ?? liveRuns.find((r) => r.kind === "chat" && r.agentId === agentId && !isSideChatChannelId(r.channelId));

  const wakeAsync: ReadonlyArray<{ agentId: string; channelId: string; rootTaskId?: string; wakeOnComplete: boolean }> = [
    ...activeAsyncCommands.filter((c) => c.wakeOnComplete),
    ...activeAsyncSubagents.filter((s) => s.wakeOnComplete),
  ];
  const directAsyncCmds = wakeAsync.filter((c) => (
    !c.rootTaskId && !isSideChatChannelId(c.channelId) && (directChannelId ? c.channelId === directChannelId : c.agentId === agentId)
  ));
  const collapsedExtAsyncCmds = collapsedSet
    ? wakeAsync.filter((c) => !c.rootTaskId && collapsedSet.has(c.channelId))
    : [];
  const taskAsyncCmds = wakeAsync.filter((c) => (Boolean(c.rootTaskId) || isSideChatChannelId(c.channelId)) && c.agentId === agentId);
  const anyAgentAsyncCmds = wakeAsync.filter((c) => c.agentId === agentId);
  const rowAsyncCount = directAsyncCmds.length + collapsedExtAsyncCmds.length;

  const taskRunCount = liveRuns.filter((r) => (r.kind === "task" || isSideChatChannelId(r.channelId)) && r.agentId === agentId).length;
  const activeRowChatRun = directChatRun ?? collapsedExtChatRun ?? (
    // If direct channel hasn't been created yet or chat run is directly owned by this agent
    !directChannelId ? anyAgentChatRun : undefined
  );
  const effectiveTaskCount = Math.max(
    taskRunCount,
    !anyAgentChatRun && fallbackActiveCount > 0 ? fallbackActiveCount : 0,
  );
  const isBusy = Boolean(anyAgentChatRun) || effectiveTaskCount > 0 || anyAgentAsyncCmds.length > 0;

  let avatarScene: PartnerCompanionScene = "idle";
  if (pendingApprovalCount > 0) {
    avatarScene = "waiting";
  } else if (activeRowChatRun) {
    avatarScene = chatPhaseToAvatarScene(activeRowChatRun.phase);
  } else if (anyAgentChatRun) {
    avatarScene = chatPhaseToAvatarScene(anyAgentChatRun.phase);
  } else if (effectiveTaskCount > 0 || anyAgentAsyncCmds.length > 0) {
    avatarScene = "tooling";
  }

  if (pendingApprovalCount > 0) {
    return {
      ...(activeRowChatRun ? { chatRun: activeRowChatRun } : {}),
      taskRunCount: effectiveTaskCount,
      asyncCommandCount: anyAgentAsyncCmds.length,
      isBusy,
      avatarScene,
      badgeKind: "approval",
      badgeLabel: tr("{count} 待批", "{count} pending", { count: pendingApprovalCount }),
    };
  }
  if (activeRowChatRun) {
    return {
      chatRun: activeRowChatRun,
      taskRunCount: effectiveTaskCount,
      asyncCommandCount: anyAgentAsyncCmds.length,
      isBusy,
      avatarScene,
      badgeKind: "chat",
      badgeLabel: formatLiveChatPhaseLabel(activeRowChatRun.phase),
    };
  }
  if (rowAsyncCount > 0) {
    return {
      taskRunCount: effectiveTaskCount,
      asyncCommandCount: anyAgentAsyncCmds.length,
      isBusy,
      avatarScene,
      badgeKind: "async",
      badgeLabel: rowAsyncCount > 1
        ? tr("{count} 后台执行中", "{count} in background", { count: rowAsyncCount })
        : tr("后台执行中", "In background"),
    };
  }
  if (taskRunCount > 0) {
    return {
      taskRunCount: effectiveTaskCount,
      asyncCommandCount: anyAgentAsyncCmds.length,
      isBusy,
      avatarScene,
      badgeKind: "task",
      badgeLabel: effectiveTaskCount > 1
        ? tr("{count} 任务中", "{count} tasks", { count: effectiveTaskCount })
        : tr("任务中", "Task running"),
    };
  }
  if (taskAsyncCmds.length > 0) {
    return {
      taskRunCount: effectiveTaskCount,
      asyncCommandCount: anyAgentAsyncCmds.length,
      isBusy,
      avatarScene,
      badgeKind: "async",
      badgeLabel: taskAsyncCmds.length > 1
        ? tr("{count} 后台执行中", "{count} in background", { count: taskAsyncCmds.length })
        : tr("后台执行中", "In background"),
    };
  }
  if (effectiveTaskCount > 0) {
    return {
      taskRunCount: effectiveTaskCount,
      asyncCommandCount: anyAgentAsyncCmds.length,
      isBusy,
      avatarScene,
      badgeKind: "task",
      badgeLabel: effectiveTaskCount > 1
        ? tr("{count} 任务中", "{count} tasks", { count: effectiveTaskCount })
        : tr("任务中", "Task running"),
    };
  }
  return {
    taskRunCount: 0,
    asyncCommandCount: anyAgentAsyncCmds.length,
    isBusy,
    avatarScene,
    badgeKind: null,
    badgeLabel: "",
  };
}

export interface PartnersNavActivitySummary {
  pendingApprovals: number;
  activeChatCount: number;
  activeAsyncCount: number;
  status: "pending" | "running" | "idle";
  tooltipSuffix: string;
}

export function summarizePartnersNavActivity(params: {
  liveRuns: readonly LiveRunSummary[];
  activeAsyncCommands?: readonly ActiveAsyncCommandSummary[];
  activeAsyncSubagents?: readonly ActiveAsyncSubagentSummary[];
  pendingChatApprovalCount: number;
}): PartnersNavActivitySummary {
  const activeChatCount = params.liveRuns.filter((r) => r.kind === "chat" && !isSideChatChannelId(r.channelId)).length;
  const activeAsyncCount = (params.activeAsyncCommands ?? []).filter((c) => !c.rootTaskId && !isSideChatChannelId(c.channelId) && c.wakeOnComplete).length
    + (params.activeAsyncSubagents ?? []).filter((s) => !s.rootTaskId && !isSideChatChannelId(s.channelId) && s.wakeOnComplete).length;
  const pendingApprovals = Math.max(0, params.pendingChatApprovalCount);

  const formatActiveChats = (count: number): string => (
    count === 1
      ? tr("{count} 个对话输出中", "1 chat responding", { count })
      : tr("{count} 个对话输出中", "{count} chats responding", { count })
  );
  const formatActiveAsync = (count: number): string => (
    count === 1
      ? tr("{count} 项后台执行中", "1 background job", { count })
      : tr("{count} 项后台执行中", "{count} background jobs", { count })
  );
  const formatPendingApprovals = (count: number): string => (
    count === 1
      ? tr("{count} 项待审批", "1 pending approval", { count })
      : tr("{count} 项待审批", "{count} pending approvals", { count })
  );

  if (pendingApprovals > 0) {
    const runningParts: string[] = [];
    if (activeChatCount > 0) runningParts.push(formatActiveChats(activeChatCount));
    if (activeAsyncCount > 0) runningParts.push(formatActiveAsync(activeAsyncCount));
    const pendingLabel = formatPendingApprovals(pendingApprovals);
    return {
      pendingApprovals,
      activeChatCount,
      activeAsyncCount,
      status: "pending",
      tooltipSuffix: runningParts.length > 0
        ? `${pendingLabel} · ${runningParts.join(" · ")}`
        : pendingLabel,
    };
  }
  if (activeChatCount > 0 || activeAsyncCount > 0) {
    const parts: string[] = [];
    if (activeChatCount > 0) parts.push(formatActiveChats(activeChatCount));
    if (activeAsyncCount > 0) parts.push(formatActiveAsync(activeAsyncCount));
    return {
      pendingApprovals: 0,
      activeChatCount,
      activeAsyncCount,
      status: "running",
      tooltipSuffix: parts.join(" · "),
    };
  }
  return {
    pendingApprovals: 0,
    activeChatCount: 0,
    activeAsyncCount: 0,
    status: "idle",
    tooltipSuffix: "",
  };
}
