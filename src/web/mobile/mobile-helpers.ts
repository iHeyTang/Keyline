import { renderInlineBlocksForExternalText, stripAgentDirectives } from "../../../packages/agent/text-sanitize.ts";
import type {
  ActiveAsyncCommandSummary,
  AgentProfile,
  ApprovalRequest,
  Channel,
  LiveRunSummary,
  MatterInteractionState,
  MatterSummary,
  TaskProject,
} from "../../../packages/agent/protocol.ts";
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
  query?: string;
}): {
  partners: MobilePartnerRowViewModel[];
  topicChannels: Channel[];
} {
  const {
    agents,
    channels,
    approvals,
    liveRuns,
    activeAsyncCommands,
    activeRunCountsByAgent = {},
    query = "",
  } = params;

  const activeAgents = agents.filter((a) => !a.archived);
  const agentsById = new Map(activeAgents.map((a) => [a.id, a]));
  const pendingByChannel = countPendingChatApprovalsByChannel(approvals);
  const q = query.trim().toLowerCase();

  const partners: MobilePartnerRowViewModel[] = [];
  for (const agent of activeAgents) {
    const directChannel = findCanonicalDirectChannel(channels, agent.id);
    const externalChannels = channels
      .filter((ch) => !ch.archived && isExternalChannel(ch) && ch.primaryAgentId === agent.id)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

    if (q) {
      const hay = `${agent.name} ${agent.roleTitle ?? ""} ${agent.description ?? ""} ${directChannel?.title ?? ""}`.toLowerCase();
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

    partners.push({
      agent,
      ...(directChannel ? { directChannel } : {}),
      externalChannels,
      lastActivityAt,
      pendingApprovalCount,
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

  const topicChannels = selectTopicChannels(channels, agentsById, query);
  return { partners, topicChannels };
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
