import {
  extractLeadingMentionTokens,
  resolveMentionToken,
  type MentionableAgent,
} from "../../packages/agent/agent-mention.ts";
import type {
  AgentProfile,
  BackgroundTask,
  MatterRunSummary,
  MatterSummary,
  MatterTimelineItem,
} from "../../packages/agent/protocol.ts";
import { getIntlLocale, tr } from "./i18n.ts";
import { resolveMatterRootTurnAgentId } from "./matter-thread-order.ts";

export type MatterMemberLiveState = "working" | "queued" | "idle";

export interface MatterGroupMember {
  agent: AgentProfile;
  isOwner: boolean;
  liveState: MatterMemberLiveState;
  activeTaskId?: string;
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
  kind: "direct_partner" | "multi_partner_owner";
  badge: string;
  text: string;
  targetAgentIds: string[];
}

const LIVE_STATE_PRIORITY: Record<MatterMemberLiveState, number> = {
  working: 0,
  queued: 1,
  idle: 2,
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

  const liveByAgent = new Map<string, { state: MatterMemberLiveState; taskId?: string; title?: string }>();
  const recordState = (agentId: string | undefined, state: MatterMemberLiveState, taskId?: string, title?: string) => {
    if (!agentId) return;
    const prev = liveByAgent.get(agentId);
    if (!prev) {
      liveByAgent.set(agentId, { state, ...(taskId ? { taskId } : {}), ...(title ? { title } : {}) });
      return;
    }
    const merged = mergeLiveState(prev.state, state);
    liveByAgent.set(agentId, {
      state: merged,
      taskId: merged === state && taskId ? taskId : prev.taskId,
      title: merged === state && title ? title : prev.title,
    });
  };

  if (matter.task.status === "running") {
    const rootActorId = resolveMatterRootTurnAgentId(matter, runsByTask[matter.task.id]);
    recordState(rootActorId, "working", matter.task.id, matter.task.title);
  } else if (matter.task.status === "queued") {
    recordState(resolveMatterRootTurnAgentId(matter), "queued", matter.task.id, matter.task.title);
  }

  const participatedIds = new Set<string>();
  for (const sub of subtasks) {
    if (!sub.assigneeAgentId) continue;
    participatedIds.add(sub.assigneeAgentId);
    if (sub.status === "running") {
      recordState(sub.assigneeAgentId, "working", sub.id, sub.title);
    } else if (sub.status === "queued") {
      recordState(sub.assigneeAgentId, "queued", sub.id, sub.title);
    }
  }

  for (const ev of timeline) {
    if (ev.kind === "followup" && ev.fromAgentId) {
      participatedIds.add(ev.fromAgentId);
      const status = typeof ev.metadata?.status === "string" ? ev.metadata.status : undefined;
      if (status === "running" || ev.subKind === "followup_running") {
        recordState(ev.fromAgentId, "working", ev.taskId, ev.title);
      } else if (status === "queued" || ev.subKind === "followup_queued") {
        recordState(ev.fromAgentId, "queued", ev.taskId, ev.title);
      }
    }
    if ((ev.kind === "review" || ev.kind === "subtask_event") && ev.fromAgentId) {
      participatedIds.add(ev.fromAgentId);
    }
  }

  for (const [taskId, run] of Object.entries(runsByTask)) {
    if (run.status === "running" && run.agentId) {
      recordState(run.agentId, "working", taskId);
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
      ? tr("主控", "Lead")
      : liveState === "working" || liveState === "queued"
        ? tr("工作中", "Working")
        : tr("协助", "Helper");
    members.push({
      agent,
      isOwner,
      liveState,
      ...(live?.taskId ? { activeTaskId: live.taskId } : {}),
      ...(live?.title ? { activeTaskTitle: live.title } : {}),
      roleLabel,
    });
  }

  members.sort((a, b) => {
    if (a.isOwner !== b.isOwner) return a.isOwner ? -1 : 1;
    const stateDiff = LIVE_STATE_PRIORITY[a.liveState] - LIVE_STATE_PRIORITY[b.liveState];
    if (stateDiff !== 0) return stateDiff;
    return a.agent.name.localeCompare(b.agent.name, getIntlLocale());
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
  agents: readonly MentionableAgent[];
  ownerId?: string;
  ownerName?: string;
}): MatterComposerRoutingHint | null {
  const { text, agents, ownerId, ownerName = tr("负责人", "Lead") } = params;
  const trimmed = text.trim();

  const mentioned: MentionableAgent[] = [];
  if (trimmed.includes("@") && agents.length > 0) {
    const tokens = extractLeadingMentionTokens(trimmed, agents);
    for (const token of tokens) {
      const matched = resolveMentionToken(agents, token);
      if (matched && !mentioned.some((m) => m.id === matched.id)) {
        mentioned.push(matched);
      }
    }
  }

  if (mentioned.length === 1) {
    const target = mentioned[0]!;
    if (ownerId && target.id === ownerId) return null;
    return {
      kind: "direct_partner",
      badge: tr("直接发言", "Direct Reply"),
      text: tr("本条将由「{name}」直接回复", "{name} will reply directly to this message", { name: target.name }),
      targetAgentIds: [target.id],
    };
  }

  if (mentioned.length >= 2) {
    return {
      kind: "multi_partner_owner",
      badge: tr("多伙伴协作", "Multi-Partner"),
      text: tr(
        "{count} 位伙伴分别回复，再由「{owner}」汇总",
        "{count} partners will reply separately. {owner} will summarize their replies.",
        { count: mentioned.length, owner: ownerName },
      ),
      targetAgentIds: mentioned.map((a) => a.id),
    };
  }

  return null;
}
