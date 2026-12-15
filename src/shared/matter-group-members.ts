import {
  extractMentionTokens,
  resolveMentionToken,
  type MentionableAgent,
} from "../../packages/agent/agent-mention.ts";
import {
  parseMatterReviewInstruction,
  type SlashCommandId,
} from "../../packages/agent/composer-commands.ts";
import type {
  AgentProfile,
  BackgroundTask,
  MatterRunSummary,
  MatterSummary,
  MatterTimelineItem,
} from "../../packages/agent/protocol.ts";

export type MatterMemberLiveState = "reviewing" | "working" | "queued" | "idle";

export interface MatterGroupMember {
  agent: AgentProfile;
  isOwner: boolean;
  liveState: MatterMemberLiveState;
  activeTaskTitle?: string;
  roleLabel: string;
}

export interface MatterGroupRoster {
  members: MatterGroupMember[];
  invitablePeers: AgentProfile[];
  activeMembers: MatterGroupMember[];
  activePeerMembers: MatterGroupMember[];
}

export interface MatterComposerRoutingHint {
  kind: "direct_partner" | "multi_partner_owner" | "review_specific" | "review_auto" | "review_multi";
  tone: "accent" | "purple";
  badge: string;
  text: string;
  targetAgentIds: string[];
}

const LIVE_STATE_PRIORITY: Record<MatterMemberLiveState, number> = {
  reviewing: 0,
  working: 1,
  queued: 2,
  idle: 3,
};

function mergeLiveState(
  current: MatterMemberLiveState,
  candidate: MatterMemberLiveState,
): MatterMemberLiveState {
  return LIVE_STATE_PRIORITY[candidate] < LIVE_STATE_PRIORITY[current] ? candidate : current;
}

export function buildMatterGroupRoster(params: {
  matter: MatterSummary;
  subtasks?: readonly BackgroundTask[];
  timeline?: readonly MatterTimelineItem[];
  runsByTask?: Record<string, MatterRunSummary>;
  agents: readonly AgentProfile[];
}): MatterGroupRoster {
  const { matter, subtasks = [], timeline = [], runsByTask = {}, agents } = params;
  const agentsById = new Map<string, AgentProfile>(agents.map((a) => [a.id, a]));
  const ownerId = matter.ownerAgentId;

  const liveByAgent = new Map<string, { state: MatterMemberLiveState; title?: string }>();
  const reviewedByAgent = new Set<string>();
  const recordState = (agentId: string | undefined, state: MatterMemberLiveState, title?: string) => {
    if (!agentId) return;
    const prev = liveByAgent.get(agentId);
    if (!prev) {
      liveByAgent.set(agentId, { state, ...(title ? { title } : {}) });
      return;
    }
    const merged = mergeLiveState(prev.state, state);
    liveByAgent.set(agentId, {
      state: merged,
      title: merged === state && title ? title : prev.title,
    });
  };

  if (matter.task.status === "running") {
    recordState(ownerId, "working", matter.task.title);
  } else if (matter.task.status === "queued") {
    recordState(ownerId, "queued", matter.task.title);
  }

  const participatedIds = new Set<string>();
  for (const sub of subtasks) {
    if (!sub.assigneeAgentId) continue;
    participatedIds.add(sub.assigneeAgentId);
    const isReview = sub.taskKind === "review";
    if (isReview) reviewedByAgent.add(sub.assigneeAgentId);
    if (sub.status === "running") {
      recordState(sub.assigneeAgentId, isReview ? "reviewing" : "working", sub.title);
    } else if (sub.status === "queued") {
      recordState(sub.assigneeAgentId, "queued", sub.title);
    }
  }

  for (const ev of timeline) {
    if (ev.kind === "followup" && ev.fromAgentId) {
      participatedIds.add(ev.fromAgentId);
      const status = typeof ev.metadata?.status === "string" ? ev.metadata.status : undefined;
      if (status === "running" || ev.subKind === "followup_running") {
        recordState(ev.fromAgentId, "working", ev.title);
      } else if (status === "queued" || ev.subKind === "followup_queued") {
        recordState(ev.fromAgentId, "queued", ev.title);
      }
    }
    if (ev.kind === "review" && ev.fromAgentId) {
      participatedIds.add(ev.fromAgentId);
      reviewedByAgent.add(ev.fromAgentId);
    }
    if (ev.kind === "subtask_event" && ev.fromAgentId) {
      participatedIds.add(ev.fromAgentId);
    }
  }

  for (const run of Object.values(runsByTask)) {
    if (run.status === "running" && run.agentId) {
      recordState(run.agentId, "working");
    }
  }

  const memberIds = new Set<string>();
  if (ownerId && agentsById.has(ownerId)) {
    memberIds.add(ownerId);
  }
  for (const cid of matter.collaboratorIds ?? []) {
    if (agentsById.has(cid)) memberIds.add(cid);
  }
  for (const pid of participatedIds) {
    if (agentsById.has(pid)) memberIds.add(pid);
  }
  for (const aid of liveByAgent.keys()) {
    if (agentsById.has(aid)) memberIds.add(aid);
  }

  const members: MatterGroupMember[] = [];
  for (const id of memberIds) {
    const agent = agentsById.get(id);
    if (!agent) continue;
    const isOwner = id === ownerId;
    const live = liveByAgent.get(id);
    const liveState: MatterMemberLiveState = live?.state ?? "idle";
    const roleLabel = isOwner
      ? "负责人"
      : liveState === "reviewing" || reviewedByAgent.has(id)
        ? "独立复核"
        : liveState === "working" || liveState === "queued"
          ? "协作中"
          : "已参与";
    members.push({
      agent,
      isOwner,
      liveState,
      ...(live?.title ? { activeTaskTitle: live.title } : {}),
      roleLabel,
    });
  }

  members.sort((a, b) => {
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
    const stateDiff = LIVE_STATE_PRIORITY[a.liveState] - LIVE_STATE_PRIORITY[b.liveState];
    if (stateDiff !== 0) return stateDiff;
    return a.agent.name.localeCompare(b.agent.name, "zh-CN");
  });

  const matterOrgId = matter.task.orgId ?? agentsById.get(ownerId)?.orgId;
  const invitablePeers = agents.filter((a) => (
    !a.archived
    && !memberIds.has(a.id)
    && (!matterOrgId || !a.orgId || a.orgId === matterOrgId)
  ));

  const activeMembers = members.filter((m) => m.liveState !== "idle");
  const activePeerMembers = activeMembers.filter((m) => !m.isOwner);

  return {
    members,
    invitablePeers,
    activeMembers,
    activePeerMembers,
  };
}

export function resolveMatterComposerRouting(params: {
  text: string;
  commandId?: SlashCommandId | null;
  agents: readonly MentionableAgent[];
  ownerId?: string;
  ownerName?: string;
}): MatterComposerRoutingHint | null {
  const { text, commandId, agents, ownerId, ownerName = "负责人" } = params;
  const trimmed = text.trim();
  const parsedReview = parseMatterReviewInstruction(trimmed);
  const isReview = commandId === "review" || parsedReview.isReview;

  const mentioned: MentionableAgent[] = [];
  if (trimmed.includes("@") && agents.length > 0) {
    const tokens = extractMentionTokens(trimmed, agents);
    for (const token of tokens) {
      const matched = resolveMentionToken(agents, token);
      if (matched && !mentioned.some((m) => m.id === matched.id)) {
        mentioned.push(matched);
      }
    }
  }

  if (isReview) {
    if (mentioned.length === 1) {
      const reviewer = mentioned[0]!;
      return {
        kind: "review_specific",
        tone: "purple",
        badge: "独立复核",
        text: `将邀请「${reviewer.name}」以全新独立上下文进群审查并发言`,
        targetAgentIds: [reviewer.id],
      };
    }
    if (mentioned.length >= 2) {
      const names = mentioned.map((a) => a.name).join("、");
      return {
        kind: "review_multi",
        tone: "purple",
        badge: "协同复核",
        text: `将由负责人「${ownerName}」统筹，邀请 ${names} 进群开展复核`,
        targetAgentIds: mentioned.map((a) => a.id),
      };
    }
    const hasPeer = agents.some((a) => a.id !== ownerId);
    return {
      kind: "review_auto",
      tone: "purple",
      badge: "独立复核",
      text: hasPeer
        ? "将自动邀请合适伙伴以全新独立上下文进群审查（也可 @指定伙伴）"
        : "将以全新独立上下文复核当前产出，并在对话流中直接发表意见",
      targetAgentIds: [],
    };
  }

  if (mentioned.length === 1) {
    const target = mentioned[0]!;
    if (ownerId && target.id === ownerId) return null;
    return {
      kind: "direct_partner",
      tone: "accent",
      badge: "直接发言",
      text: `本条将直接由「${target.name}」进群响应`,
      targetAgentIds: [target.id],
    };
  }

  if (mentioned.length >= 2) {
    const names = mentioned.map((a) => a.name).join("、");
    return {
      kind: "multi_partner_owner",
      tone: "accent",
      badge: "群聊协同",
      text: `已点名 ${mentioned.length} 位伙伴（${names}）· 由负责人「${ownerName}」统筹并调度进群协作`,
      targetAgentIds: mentioned.map((a) => a.id),
    };
  }

  return null;
}
