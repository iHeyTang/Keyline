import { renderInlineBlocksForExternalText, stripAgentDirectives } from "../../../packages/agent/text-sanitize.ts";
import type {
  ActiveAsyncCommandSummary,
  AgentProfile,
  ApprovalRequest,
  BackgroundTask,
  Channel,
  LiveRunSummary,
  MatterInteractionState,
  MatterSummary,
  MatterTimelineItem,
  MemoryLearningReceipt,
  TaskProject,
} from "../../../packages/agent/protocol.ts";
import type { MatterThreadEntry } from "../../shared/matter-thread-order.ts";
import type { MatterTimelinePresentation } from "../../shared/matter-thread-presentation.ts";
import { matterAttention } from "../../shared/matter-attention.ts";
import {
  countPendingChatApprovalsByChannel,
  normalizeApprovalRequests,
} from "../../shared/approval-presentation.ts";
import { getIntlLocale, tr } from "../../shared/i18n.ts";
import {
  isCollapsedAutomationMatter,
  isMatterUnseen,
  partitionTaskRailMatters,
  selectTaskRailMatters,
  splitTaskRailActiveMatters,
  resolveMatterInteractionState,
  type TaskRailAutomatedSummary,
} from "../../shared/matter-disposition.ts";
import {
  findCanonicalDirectChannel,
  isExternalChannel,
  isPrimaryDirectChannel,
  isTopicChannel,
  selectExternalChannels,
  selectTopicChannels,
} from "../../panels/chat-channel-model.ts";
import {
  resolvePartnerRowLiveStatus,
  type PartnerRowLiveStatus,
} from "../../panels/partner-sidebar-status.ts";

export type MobileRootTab = "tasks" | "partners" | "approvals" | "me";

export type MobileTaskFilter = "my_turn" | "in_progress" | "waiting" | "closed" | "all";

export type MobileMatterDetailTab = "thread" | "overview" | "deliverables";

export interface MobileMatterStatusPresentation {
  state: MatterInteractionState;
  label: string;
  tone: "warn" | "accent" | "info" | "muted" | "ok";
  unseen: boolean;
}

// Only transform assistant summaries, never the original user request or command.
export function mobileCardSummary(raw: string): string {
  if (!/```[ \t]*(?:a2ui(?:-tool)?|keyline-(?:a2ui|tool|card|snippet))\b/i.test(raw)) return raw;
  return renderInlineBlocksForExternalText(raw).replace(/\*\*(.+?)\*\*/g, "$1") || stripAgentDirectives(raw);
}

export function formatMobileTime(ts: number | undefined, nowMs = Date.now()): string {
  if (!ts || !Number.isFinite(ts)) return "";
  const diffMs = Math.max(0, nowMs - ts);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return tr("刚刚", "Now");
  if (diffMin < 60) return tr("{n} 分钟前", "{n}m ago", { n: diffMin });

  const date = new Date(ts);
  const now = new Date(nowMs);
  const locale = getIntlLocale();
  const isSameDay =
    date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();

  if (isSameDay) {
    return date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false });
  }

  const yesterday = new Date(nowMs - 86_400_000);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear()
    && date.getMonth() === yesterday.getMonth()
    && date.getDate() === yesterday.getDate();

  if (isYesterday) {
    return tr("昨天", "Yesterday");
  }

  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}/${date.getDate()}`;
  }

  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

export function formatMobileBytes(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function describeMobileMatterStatus(
  matter: MatterSummary,
  pendingApprovalCount?: number,
): MobileMatterStatusPresentation {
  const state = resolveMatterInteractionState(matter, {
    ...(pendingApprovalCount !== undefined ? { pendingApprovalCount } : {}),
  });
  const unseen = isMatterUnseen(matter);

  switch (state) {
    case "awaiting_approval":
      return {
        state,
        label: tr("待审批", "Approval"),
        tone: "warn",
        unseen: false,
      };
    case "needs_review":
      return {
        state,
        label: unseen ? tr("新交付", "New Update") : tr("待验收", "Needs Review"),
        tone: "accent",
        unseen,
      };
    case "in_progress":
      return {
        state,
        label: matter.task.status === "queued"
          ? tr("排队中", "Queued")
          : tr("进行中", "Running"),
        tone: "info",
        unseen: false,
      };
    case "waiting":
      return {
        state,
        label: tr("搁置中", "Waiting"),
        tone: "muted",
        unseen: false,
      };
    case "closed":
      return {
        state,
        label: matter.matterPhase === "cancelled"
          ? tr("已取消", "Cancelled")
          : tr("已完成", "Done"),
        tone: "ok",
        unseen: false,
      };
  }
}

export function normalizeMobileNewTaskProjectId(projectId?: string | null): string | undefined {
  const clean = (projectId ?? "").trim();
  if (!clean || clean === "all" || clean === "unassigned") return undefined;
  return clean;
}

export function mobileNewTaskDraftSlotId(projectId?: string, ownerAgentId?: string): string {
  const cleanProject = normalizeMobileNewTaskProjectId(projectId);
  const cleanOwner = (ownerAgentId ?? "").trim();
  if (cleanProject && cleanOwner) return `${cleanProject}:${cleanOwner}`;
  if (cleanProject) return cleanProject;
  if (cleanOwner) return `agent:${cleanOwner}`;
  return "";
}

export function isChiefOfStaffAgent(
  agent: Pick<AgentProfile, "id" | "isSecretary"> | undefined | null,
  secretaryAgentId?: string,
): boolean {
  if (!agent) return false;
  if (agent.isSecretary) return true;
  if (secretaryAgentId && agent.id === secretaryAgentId) return true;
  return agent.id === "agent:general" || agent.id === "agent:coordinator";
}

export function findChiefOfStaffAgent<T extends Pick<AgentProfile, "id" | "isSecretary" | "archived">>(
  agents: readonly T[],
  secretaryAgentId?: string,
): T | undefined {
  const active = agents.filter((a) => !a.archived);
  if (active.length === 0) return undefined;
  return active.find((a) => a.isSecretary)
    ?? (secretaryAgentId ? active.find((a) => a.id === secretaryAgentId) : undefined)
    ?? active.find((a) => a.id === "agent:general")
    ?? active.find((a) => a.id === "agent:coordinator")
    ?? active[0];
}

const ENGINE_PRESET_LABELS: Record<string, string> = {
  keyline: "Keyline AI",
  builtin: "Keyline AI",
  local: "Keyline AI",
  pi: "Keyline AI",
  claude: "Claude Code",
  "claude-code": "Claude Code",
  anthropic: "Claude",
  codex: "Codex",
  openai: "OpenAI",
  gemini: "Gemini",
  codebuddy: "CodeBuddy",
  opencode: "OpenCode",
  cursor: "Cursor",
  copilot: "Copilot",
  grok: "Grok",
  kiro: "Kiro",
  goose: "Goose",
  cline: "Cline",
  hermes: "Hermes",
  openclaw: "OpenClaw",
};

export function formatMobileAgentEngineSummary(
  agent?: Pick<AgentProfile, "runtimeProviderId" | "runtimeOverride"> | null,
): string {
  const rawProvider = (agent?.runtimeProviderId ?? "").trim();
  const normalized = rawProvider.replace(/^(?:rt|provider):/i, "").trim();
  const lower = normalized.toLowerCase();
  const providerLabel = ENGINE_PRESET_LABELS[lower]
    ?? Object.entries(ENGINE_PRESET_LABELS).find(([k]) => lower.includes(k))?.[1]
    ?? (normalized || tr("默认引擎", "Default Engine"));
  const overrideModel = typeof agent?.runtimeOverride?.model === "string"
    ? agent.runtimeOverride.model.trim()
    : "";
  return overrideModel ? `${providerLabel} · ${overrideModel}` : providerLabel;
}

export function isLegacyLocalChannel(ch: Pick<Channel, "id" | "kind" | "parentTaskId" | "archived" | "lastReplyAt">): boolean {
  if (ch.archived) return false;
  if (isTopicChannel(ch)) return true;
  return isPrimaryDirectChannel(ch) && Boolean(ch.lastReplyAt);
}

export function isMobileChannelUnread(ch?: Pick<Channel, "lastReplyAt" | "lastViewedAt"> | null): boolean {
  if (!ch?.lastReplyAt || !Number.isFinite(ch.lastReplyAt)) return false;
  return ch.lastReplyAt > (ch.lastViewedAt ?? 0);
}

export function filterMobileMatters(params: {
  matters: readonly MatterSummary[];
  pendingApprovalsByMatter?: ReadonlyMap<string, ApprovalRequest>;
  filter: MobileTaskFilter;
  projectId: string;
  query: string;
  agentsById: ReadonlyMap<string, AgentProfile>;
}): {
  items: MatterSummary[];
  automatedItems: MatterSummary[];
  automatedSummary: TaskRailAutomatedSummary;
  counts: Record<MobileTaskFilter, number>;
} {
  const { filter, projectId, query, agentsById } = params;
  const matters = selectTaskRailMatters(params.matters);
  const scopedByProject = projectId === "all"
    ? [...matters]
    : projectId === "unassigned"
      ? matters.filter((m) => !m.task.projectId)
      : matters.filter((m) => m.task.projectId === projectId);

  const normalizedQuery = query.trim().toLowerCase();
  const searched = normalizedQuery
    ? scopedByProject.filter((m) => {
        const owner = agentsById.get(m.ownerAgentId || m.task.ownerAgentId || "");
        const attention = matterAttention(m, params.pendingApprovalsByMatter?.get(m.task.id));
        const haystack = `${m.task.title} ${m.bossSummary ?? ""} ${m.task.text ?? ""} ${owner?.name ?? ""} ${attention?.text ?? ""}`.toLowerCase();
        return haystack.includes(normalizedQuery);
      })
    : scopedByProject;

  const partitioned = partitionTaskRailMatters(searched);
  const activeSplit = splitTaskRailActiveMatters(partitioned.activeOrdered);

  // When searching, surface matching automated tasks directly so search results are never hidden behind a fold.
  if (normalizedQuery) {
    const counts: Record<MobileTaskFilter, number> = {
      my_turn: partitioned.myTurn.allMyTurn.length,
      in_progress: partitioned.inProgress.length,
      waiting: partitioned.waiting.length,
      closed: partitioned.closed.length,
      all: searched.length,
    };
    let items: MatterSummary[];
    switch (filter) {
      case "my_turn": items = partitioned.myTurn.allMyTurn; break;
      case "in_progress": items = partitioned.inProgress; break;
      case "waiting": items = partitioned.waiting; break;
      case "closed": items = partitioned.closed; break;
      case "all":
      default:
        items = [...partitioned.activeOrdered, ...partitioned.waiting, ...partitioned.closed];
        break;
    }
    return {
      items,
      automatedItems: [],
      automatedSummary: {
        total: 0,
        decisionCount: 0,
        interruptedCount: 0,
        urgentCount: 0,
        newReplyCount: 0,
        viewedPendingCount: 0,
        inProgressCount: 0,
        reviewableCompletedIds: [],
        hasUrgent: false,
        topTone: null,
      },
      counts,
    };
  }

  const primaryMyTurn = partitioned.myTurn.allMyTurn.filter((m) => !isCollapsedAutomationMatter(m));
  const automatedMyTurn = partitioned.myTurn.allMyTurn.filter((m) => isCollapsedAutomationMatter(m));
  const primaryInProgress = partitioned.inProgress.filter((m) => !isCollapsedAutomationMatter(m));
  const automatedInProgress = partitioned.inProgress.filter((m) => isCollapsedAutomationMatter(m));
  const primaryWaiting = partitioned.waiting.filter((m) => !isCollapsedAutomationMatter(m));
  const automatedWaiting = partitioned.waiting.filter((m) => isCollapsedAutomationMatter(m));
  const primaryClosed = partitioned.closed.filter((m) => !isCollapsedAutomationMatter(m));
  const automatedClosed = partitioned.closed.filter((m) => isCollapsedAutomationMatter(m));

  const counts: Record<MobileTaskFilter, number> = {
    my_turn: primaryMyTurn.length,
    in_progress: primaryInProgress.length,
    waiting: primaryWaiting.length,
    closed: primaryClosed.length,
    all: activeSplit.primary.length + primaryWaiting.length + primaryClosed.length,
  };

  let items: MatterSummary[];
  let automatedItems: MatterSummary[];
  switch (filter) {
    case "my_turn":
      items = primaryMyTurn;
      automatedItems = automatedMyTurn;
      break;
    case "in_progress":
      items = primaryInProgress;
      automatedItems = automatedInProgress;
      break;
    case "waiting":
      items = primaryWaiting;
      automatedItems = automatedWaiting;
      break;
    case "closed":
      items = primaryClosed;
      automatedItems = automatedClosed;
      break;
    case "all":
    default:
      items = [...activeSplit.primary, ...primaryWaiting, ...primaryClosed];
      automatedItems = [...activeSplit.automated, ...automatedWaiting, ...automatedClosed];
      break;
  }

  const automatedSummary = filter === "all"
    ? { ...activeSplit.automatedSummary, total: automatedItems.length }
    : splitTaskRailActiveMatters(automatedItems).automatedSummary;

  return { items, automatedItems, automatedSummary, counts };
}

export interface MobilePartnerRowViewModel {
  agent: AgentProfile;
  directChannel?: Channel;
  externalChannels: Channel[];
  lastActivityAt: number;
  pendingApprovalCount: number;
  activeTaskCount: number;
  engineSummary: string;
  isChief: boolean;
  hasUnread: boolean;
  liveStatus: PartnerRowLiveStatus;
}

export function buildMobilePartnerRows(params: {
  agents: readonly AgentProfile[];
  channels: readonly Channel[];
  approvals: readonly ApprovalRequest[];
  liveRuns: readonly LiveRunSummary[];
  activeAsyncCommands: readonly ActiveAsyncCommandSummary[];
  activeRunCountsByAgent?: Record<string, number>;
  matters?: readonly MatterSummary[];
  secretaryAgentId?: string;
  query?: string;
}): {
  chiefPartner: MobilePartnerRowViewModel | null;
  specialists: MobilePartnerRowViewModel[];
  partners: MobilePartnerRowViewModel[];
  externalChannels: Channel[];
  legacyLocalChannels: Channel[];
  topicChannels: Channel[];
} {
  const {
    agents,
    channels,
    approvals,
    liveRuns,
    activeAsyncCommands,
    activeRunCountsByAgent = {},
    matters = [],
    secretaryAgentId,
    query = "",
  } = params;

  const activeAgents = agents.filter((a) => !a.archived);
  const agentsById = new Map(activeAgents.map((a) => [a.id, a]));
  const chiefAgent = findChiefOfStaffAgent(activeAgents, secretaryAgentId);
  const chiefId = chiefAgent?.id;
  const pendingByChannel = countPendingChatApprovalsByChannel(approvals);
  const q = query.trim().toLowerCase();

  const activeMatterCountsByAgent = new Map<string, number>();
  for (const m of matters) {
    const state = resolveMatterInteractionState(m);
    if (state !== "in_progress" && state !== "awaiting_approval") continue;
    const ownerId = m.ownerAgentId || m.task.ownerAgentId;
    if (ownerId) {
      activeMatterCountsByAgent.set(ownerId, (activeMatterCountsByAgent.get(ownerId) ?? 0) + 1);
    }
  }

  const partners: MobilePartnerRowViewModel[] = [];
  for (const agent of activeAgents) {
    const directChannel = findCanonicalDirectChannel(channels, agent.id);
    const externalChannels = channels
      .filter((ch) => !ch.archived && isExternalChannel(ch) && ch.primaryAgentId === agent.id)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    const engineSummary = formatMobileAgentEngineSummary(agent);

    if (q) {
      const hay = `${agent.name} ${agent.roleTitle ?? ""} ${agent.description ?? ""} ${engineSummary} ${directChannel?.title ?? ""}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const directPending = directChannel ? (pendingByChannel.get(directChannel.id) ?? 0) : 0;
    const extPending = externalChannels.reduce((sum, ch) => sum + (pendingByChannel.get(ch.id) ?? 0), 0);
    const pendingApprovalCount = directPending + extPending;

    const liveStatus = resolvePartnerRowLiveStatus({
      agentId: agent.id,
      directChannelId: directChannel?.id,
      collapsedExternalChannelIds: externalChannels.map((c) => c.id),
      liveRuns,
      activeAsyncCommands,
      fallbackActiveCount: activeRunCountsByAgent[agent.id] ?? 0,
      pendingApprovalCount,
    });

    const lastActivityAt = Math.max(
      directChannel?.lastActivityAt ?? 0,
      externalChannels[0]?.lastActivityAt ?? 0,
      agent.updatedAt ?? 0,
    );

    const hasUnread = isMobileChannelUnread(directChannel)
      || externalChannels.some((ch) => isMobileChannelUnread(ch));

    const activeTaskCount = Math.max(
      activeMatterCountsByAgent.get(agent.id) ?? 0,
      activeRunCountsByAgent[agent.id] ?? 0,
    );

    partners.push({
      agent,
      ...(directChannel ? { directChannel } : {}),
      externalChannels,
      lastActivityAt,
      pendingApprovalCount,
      activeTaskCount,
      engineSummary,
      isChief: Boolean(chiefId && agent.id === chiefId),
      hasUnread,
      liveStatus,
    });
  }

  partners.sort((a, b) => {
    if (a.pendingApprovalCount !== b.pendingApprovalCount) {
      return b.pendingApprovalCount - a.pendingApprovalCount;
    }
    if (a.liveStatus.isBusy !== b.liveStatus.isBusy) {
      return a.liveStatus.isBusy ? -1 : 1;
    }
    if (a.hasUnread !== b.hasUnread) {
      return a.hasUnread ? -1 : 1;
    }
    return b.lastActivityAt - a.lastActivityAt;
  });

  const chiefPartner = partners.find((p) => p.isChief) ?? null;
  const specialists = chiefPartner
    ? partners.filter((p) => p.agent.id !== chiefPartner.agent.id)
    : [...partners];

  const externalChannels = selectExternalChannels(channels, agentsById, query);
  const topicChannels = selectTopicChannels(channels, agentsById, query);
  const legacyLocalChannels = channels
    .filter((ch) => isLegacyLocalChannel(ch))
    .filter((ch) => {
      if (!q) return true;
      const ag = ch.primaryAgentId ? agentsById.get(ch.primaryAgentId) : undefined;
      return `${ch.title} ${ch.description ?? ""} ${ag?.name ?? ""}`.toLowerCase().includes(q);
    })
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  return { chiefPartner, specialists, partners, externalChannels, legacyLocalChannels, topicChannels };
}

export function extractLearningReceiptFromTimelineItem(
  item: Pick<MatterTimelineItem, "kind" | "subKind" | "metadata" | "at" | "title" | "body" | "fromAgentId">,
): MemoryLearningReceipt | null {
  if (item.kind !== "mail") return null;
  const raw = item.metadata?.learningReceipt;
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Partial<MemoryLearningReceipt>;
  const scope = typeof rec.scope === "string" ? rec.scope.trim() : "";
  const key = typeof rec.key === "string" ? rec.key.trim() : "";
  const summary = typeof rec.summary === "string" && rec.summary.trim()
    ? rec.summary.trim()
    : (item.body || item.title || "").trim();
  if (!scope || !key || !summary) return null;
  const scopeLabel = typeof rec.scopeLabel === "string" && rec.scopeLabel.trim()
    ? rec.scopeLabel.trim()
    : (scope.startsWith("agent:") ? tr("专精跨项目经验", "Specialist Memory") : tr("全局偏好", "Global Preference"));
  return {
    id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `${scope}:${key}:${item.at}`,
    scope,
    scopeLabel,
    key,
    summary,
    ...(typeof rec.agentId === "string" && rec.agentId ? { agentId: rec.agentId } : item.fromAgentId ? { agentId: item.fromAgentId } : {}),
    ...(typeof rec.projectId === "string" && rec.projectId ? { projectId: rec.projectId } : {}),
    ...(typeof rec.rootTaskId === "string" && rec.rootTaskId ? { rootTaskId: rec.rootTaskId } : {}),
    createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : item.at,
  };
}

export interface MobileCollaborationStep {
  entry: Extract<MatterThreadEntry, { kind: "timeline" }>;
  entryIndex: number;
  kind: "subtask" | "notice" | "qa";
  taskId?: string;
  agentId?: string;
  toAgentId?: string;
  title: string;
  body: string;
  status?: BackgroundTask["status"];
  at: number;
  artifactIds: string[];
  error?: string;
  presentation: MatterTimelinePresentation;
}

export interface MobileCollaborationGroup {
  id: string;
  anchorEntryId: string;
  foldedEntryIds: Set<string>;
  steps: MobileCollaborationStep[];
  subtaskSteps: MobileCollaborationStep[];
  participantAgentIds: string[];
  phase: "running" | "incomplete" | "completed";
  counts: {
    total: number;
    running: number;
    queued: number;
    completed: number;
    failed: number;
    stopped: number;
    interrupted: number;
  };
}

function isCollaboratorFoldCandidate(
  entry: MatterThreadEntry,
  presentation: MatterTimelinePresentation | undefined,
): MobileCollaborationStep["kind"] | null {
  if (entry.kind !== "timeline" || !presentation || presentation.kind === "hidden") return null;
  const item = entry.item;
  // Never absorb learning receipts or review turns (independent verify / QA verdicts stay prominent!)
  if (extractLearningReceiptFromTimelineItem(item)) return null;
  if (item.kind === "subtask_event") {
    if (presentation.kind === "agent_message" && presentation.turnKind === "subtask") {
      return "subtask";
    }
    return null;
  }
  if (item.kind === "mail") {
    if (item.subKind === "delegate") {
      // Root matter dispatch ("X assigned this task to Y") stays a standalone notice unless adjacent to subtasks.
      return "notice";
    }
    if (item.subKind === "handoff" && presentation.kind === "system_notice") {
      return "notice";
    }
    if (
      item.subKind === "status"
      && (item.metadata?.systemNotice === "finalizing" || item.title.startsWith("进入最终汇总："))
    ) {
      return "notice";
    }
    if (item.subKind === "question" || item.subKind === "answer") {
      return "qa";
    }
  }
  return null;
}

/**
 * Folds consecutive collaborator / delegate / parallel subtask turns into a single
 * expandable quiet collaboration card showing participating specialist avatars and
 * concise status counts, while leaving review verdicts and lead replies prominent.
 */
export function buildMobileCollaborationGroups(params: {
  entries: readonly MatterThreadEntry[];
  presentations: ReadonlyMap<string, MatterTimelinePresentation>;
  excludedEntryIds?: ReadonlySet<string>;
}): {
  groups: MobileCollaborationGroup[];
  groupByAnchorEntryId: Map<string, MobileCollaborationGroup>;
  foldedEntryIds: Set<string>;
} {
  const { entries, presentations, excludedEntryIds } = params;
  const groups: MobileCollaborationGroup[] = [];
  const groupByAnchorEntryId = new Map<string, MobileCollaborationGroup>();
  const foldedEntryIds = new Set<string>();

  let currentSteps: MobileCollaborationStep[] = [];

  const flush = () => {
    if (currentSteps.length === 0) return;
    const steps = currentSteps;
    currentSteps = [];

    const subtaskSteps = steps.filter((s) => s.kind === "subtask");
    const qaSteps = steps.filter((s) => s.kind === "qa");
    // Only form a collaboration fold card when at least one collaborator subtask or 2+ Q&A/delegate entries exist
    if (subtaskSteps.length === 0 && (qaSteps.length === 0 || steps.length < 2)) {
      return;
    }

    const participantAgentIds: string[] = [];
    const seenAgents = new Set<string>();
    const addAgent = (id?: string) => {
      if (!id || seenAgents.has(id)) return;
      seenAgents.add(id);
      participantAgentIds.push(id);
    };
    for (const s of subtaskSteps) addAgent(s.agentId);
    for (const s of steps) {
      addAgent(s.agentId);
      addAgent(s.toAgentId);
    }

    const counts = {
      total: subtaskSteps.length,
      running: 0,
      queued: 0,
      completed: 0,
      failed: 0,
      stopped: 0,
      interrupted: 0,
    };
    for (const s of subtaskSteps) {
      switch (s.status) {
        case "running": counts.running += 1; break;
        case "queued": counts.queued += 1; break;
        case "failed": counts.failed += 1; break;
        case "stopped": counts.stopped += 1; break;
        case "interrupted": counts.interrupted += 1; break;
        case "completed":
        default:
          counts.completed += 1;
          break;
      }
    }

    const phase: MobileCollaborationGroup["phase"] = (counts.running > 0 || counts.queued > 0)
      ? "running"
      : (counts.failed > 0 || counts.interrupted > 0 || counts.stopped > 0)
        ? "incomplete"
        : "completed";

    const anchor = steps[0]!;
    const groupFolded = new Set<string>();
    for (let i = 1; i < steps.length; i += 1) {
      groupFolded.add(steps[i]!.entry.id);
      foldedEntryIds.add(steps[i]!.entry.id);
    }
    const stableId = `collab:${subtaskSteps[0]?.taskId ?? anchor.entry.id}`;
    const group: MobileCollaborationGroup = {
      id: stableId,
      anchorEntryId: anchor.entry.id,
      foldedEntryIds: groupFolded,
      steps,
      subtaskSteps,
      participantAgentIds,
      phase,
      counts,
    };
    groups.push(group);
    groupByAnchorEntryId.set(group.anchorEntryId, group);
  };

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (excludedEntryIds?.has(entry.id)) {
      flush();
      continue;
    }
    if (entry.kind === "timeline") {
      const pres = presentations.get(entry.item.id);
      if (pres?.kind === "hidden") continue;
      const stepKind = isCollaboratorFoldCandidate(entry, pres);
      if (stepKind && pres) {
        const item = entry.item;
        const status = pres.kind === "agent_message" ? pres.taskStatus : undefined;
        const displayAt = typeof item.metadata?.displayAt === "number" ? item.metadata.displayAt : item.at;
        currentSteps.push({
          entry,
          entryIndex: i,
          kind: stepKind,
          ...(item.taskId ? { taskId: item.taskId } : {}),
          ...(item.fromAgentId ? { agentId: item.fromAgentId } : {}),
          ...(item.toAgentId ? { toAgentId: item.toAgentId } : {}),
          title: (item.title ?? "").trim(),
          body: (item.body ?? "").trim(),
          ...(status ? { status } : {}),
          at: displayAt,
          artifactIds: item.artifactIds ? [...item.artifactIds] : [],
          ...(typeof item.metadata?.error === "string" ? { error: item.metadata.error } : {}),
          presentation: pres,
        });
        continue;
      }
    }
    flush();
  }
  flush();

  return { groups, groupByAnchorEntryId, foldedEntryIds };
}

export function mergePendingApprovals(
  bundleApprovals: readonly unknown[],
  bridgeApprovals: readonly unknown[],
): ApprovalRequest[] {
  const combined: Array<ApprovalRequest & { approvalId?: string }> = [];
  for (const item of [...bridgeApprovals, ...bundleApprovals]) {
    if (item && typeof item === "object") {
      combined.push(item as ApprovalRequest & { approvalId?: string });
    }
  }
  const normalized = normalizeApprovalRequests(combined);
  const seen = new Set<string>();
  const out: ApprovalRequest[] = [];
  for (const ap of normalized) {
    if (!ap.id || ap.status !== "pending") continue;
    if (seen.has(ap.id)) continue;
    seen.add(ap.id);
    out.push(ap);
  }
  out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  return out;
}

export function resolveAgentAvatarEmoji(agent?: Pick<AgentProfile, "avatar"> | null): string | undefined {
  const icon = agent?.avatar?.icon?.trim();
  if (!icon) return undefined;
  // Plain ASCII icon identifiers like "sparkles" or "bot" are desktop vector keys; fall back to name initial on mobile.
  if (/^[a-z0-9_-]{2,}$/i.test(icon)) return undefined;
  return icon;
}

export function pickAvatarTint(seed: string, explicitColor?: string): string {
  if (explicitColor && /^#[0-9a-f]{3,8}$/i.test(explicitColor.trim())) {
    return explicitColor.trim();
  }
  const palette = [
    "#0a84ff",
    "#30b0c7",
    "#34c759",
    "#5856d6",
    "#af52de",
    "#ff9500",
    "#ff2d55",
    "#007aff",
  ];
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }
  return palette[Math.abs(hash) % palette.length];
}

export function formatPlatformLabel(platform: string): string {
  const lower = (platform || "").toLowerCase();
  if (lower === "darwin" || lower === "macos") return "macOS";
  if (lower === "win32" || lower === "windows") return "Windows";
  if (lower === "linux") return "Linux";
  if (lower === "ios-web") return "iPhone / iPad";
  if (lower === "android-web") return "Android";
  if (lower === "web") return tr("浏览器", "Browser");
  return platform || tr("设备", "Device");
}

export {
  detectMobileInstallEnvironment,
  extractHandoffCodeFromText,
  isIosSafariBrowser,
  isStandalonePwaDisplay,
  type MobileInstallEnvironment,
} from "../mobile-install-env.ts";

export function findProjectName(projects: readonly TaskProject[], projectId?: string | null): string | undefined {
  if (!projectId) return undefined;
  return projects.find((p) => p.id === projectId)?.name;
}

export function sanitizeExternalHref(href: string): string | null {
  const clean = (href || "").trim();
  if (!clean) return null;
  try {
    const parsed = new URL(clean, typeof window !== "undefined" ? window.location.origin : "https://keyline.local");
    if (parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "mailto:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function parseHexRgb(hex: string | undefined, fallback: [number, number, number]): [number, number, number] {
  const raw = (hex || "").trim();
  const short = /^#([0-9a-f]{3})$/i.exec(raw);
  if (short) {
    const s = short[1];
    return [
      parseInt(s[0] + s[0], 16),
      parseInt(s[1] + s[1], 16),
      parseInt(s[2] + s[2], 16),
    ];
  }
  const full = /^#([0-9a-f]{6})$/i.exec(raw);
  if (full) {
    const s = full[1];
    return [
      parseInt(s.slice(0, 2), 16),
      parseInt(s.slice(2, 4), 16),
      parseInt(s.slice(4, 6), 16),
    ];
  }
  return fallback;
}

function toHexByte(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
}

/**
 * Computes the exact RGB hex produced by compositing `.m-sheet-backdrop` over the
 * active theme canvas so iOS Safari & standalone PWA `<meta name="theme-color">`
 * and overscroll chrome match the dimmed sheet backdrop seamlessly into the status bar.
 */
export function computeMobileSheetStatusBarColor(canvasHex: string, isDark: boolean): string {
  const [br, bg, bb] = parseHexRgb(canvasHex, isDark ? [28, 28, 30] : [255, 255, 255]);
  // Mirrors `--m-sheet-backdrop`: rgb(15 17 21 / 38%) in light, rgb(0 0 0 / 54%) in dark.
  const [or, og, ob, alpha] = isDark ? [0, 0, 0, 0.54] : [15, 17, 21, 0.38];
  const r = br * (1 - alpha) + or * alpha;
  const g = bg * (1 - alpha) + og * alpha;
  const b = bb * (1 - alpha) + ob * alpha;
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}
