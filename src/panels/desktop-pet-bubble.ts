import type { ApprovalRequest, Channel, DecisionOption, MatterSummary } from "../../packages/agent/protocol.ts";
import {
  formatApprovalDisplayTitle,
  isRejectApprovalOption,
  isSideChatApproval,
  isSideChatChannelId,
  requiresFullApprovalDetails,
  resolveApprovalSideChatParentTaskId,
} from "../shared/approval-presentation.ts";
import {
  getMatterDeliveredTimestamp,
  isMatterUnseen,
  resolveMatterInteractionState,
} from "../shared/matter-disposition.ts";
import { tr } from "../shared/i18n.ts";

export type DesktopPetBubbleTone = "ready" | "warn" | "error" | "info";

export type DesktopPetBubbleKind =
  | "approval"
  | "decision"
  | "task_done"
  | "task_failed"
  | "external"
  | "chat"
  | "test"
  | "general";

export interface DesktopPetNotificationPayload {
  id: string;
  title: string;
  subtitle?: string | null;
  body: string;
  tone: DesktopPetBubbleTone;
  kind: DesktopPetBubbleKind;
  approvalId?: string | null;
  target?: Record<string, unknown> | null;
  createdAt: number;
}

export interface DesktopPetDismissCriteria {
  ids?: string[];
  taskId?: string | null;
  channelId?: string | null;
  approvalId?: string | null;
  browserTabId?: string | null;
}

export interface DesktopNotifyInvokePayload {
  [key: string]: unknown;
  id: string;
  title: string;
  subtitle?: string;
  body: string;
  target?: Record<string, unknown>;
  allowWhenFocused?: boolean;
}

export interface TrackedMatterNotificationState {
  phase: MatterSummary["matterPhase"];
  status: MatterSummary["task"]["status"];
}

const DEFAULT_MAX_QUEUE_SIZE = 5;

const ACTIVE_NOTIFICATION_PHASES = new Set<MatterSummary["matterPhase"]>([
  "triaged",
  "planning",
  "running",
  "recovering",
  "finalizing",
]);

function readNonEmptyTargetString(
  target: Record<string, unknown> | null | undefined,
  key: string,
): string | null {
  if (!target || typeof target !== "object") return null;
  const raw = target[key];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

export function extractBubbleApprovalId(
  bubble: Pick<DesktopPetNotificationPayload, "id" | "approvalId" | "target">,
): string | null {
  if (typeof bubble.approvalId === "string" && bubble.approvalId.trim()) {
    return bubble.approvalId.trim();
  }
  const fromTarget = readNonEmptyTargetString(bubble.target, "approvalId");
  if (fromTarget) return fromTarget;
  if (bubble.id.startsWith("live-approval:")) {
    const rest = bubble.id.slice("live-approval:".length).trim();
    if (rest) return rest;
  }
  return null;
}

export function extractBubbleTaskId(
  bubble: Pick<DesktopPetNotificationPayload, "id" | "target">,
): string | null {
  const fromTarget = readNonEmptyTargetString(bubble.target, "taskId");
  if (fromTarget) return fromTarget;
  for (const prefix of ["matter-done:", "matter-boss:", "matter-failed:"]) {
    if (bubble.id.startsWith(prefix)) {
      const rest = bubble.id.slice(prefix.length);
      const colonIdx = rest.indexOf(":");
      const candidate = (colonIdx === -1 ? rest : rest.slice(0, colonIdx)).trim();
      if (candidate) return candidate;
    }
  }
  return null;
}

export function extractBubbleChannelId(
  bubble: Pick<DesktopPetNotificationPayload, "target">,
): string | null {
  return readNonEmptyTargetString(bubble.target, "channelId");
}

export function extractBubbleBrowserTabId(
  bubble: Pick<DesktopPetNotificationPayload, "target">,
): string | null {
  return readNonEmptyTargetString(bubble.target, "browserTabId");
}

export function isStickyPetBubble(kind: DesktopPetBubbleKind): boolean {
  return kind === "approval" || kind === "decision";
}

export function resolvePetBubbleAutoDismissMs(
  bubble: Pick<DesktopPetNotificationPayload, "kind">,
): number | null {
  switch (bubble.kind) {
    case "approval":
    case "decision":
      return null;
    case "external":
      return 9000;
    case "task_failed":
      return 8500;
    case "task_done":
      return 6800;
    case "chat":
      return 6200;
    case "test":
      return 5800;
    default:
      return 6500;
  }
}

/**
 * Auto-dismiss duration for non-sticky routine bubbles sitting behind a sticky bubble in the stack.
 * Prevents head-of-line blocking from leaving stale routine toasts queued indefinitely behind an approval.
 */
export function resolvePetBubbleBackgroundAutoDismissMs(
  bubble: Pick<DesktopPetNotificationPayload, "kind">,
): number | null {
  const base = resolvePetBubbleAutoDismissMs(bubble);
  if (base === null) return null;
  return Math.max(base, 14_000);
}

export function resolvePetBubbleActionHint(
  bubble: Pick<DesktopPetNotificationPayload, "kind">,
): string {
  switch (bubble.kind) {
    case "task_done":
      return tr("查看交付 →", "View delivery →");
    case "task_failed":
      return tr("查看原因 →", "View details →");
    case "decision":
    case "approval":
      return tr("前往任务处理 →", "Open task →");
    case "external":
      return tr("查看消息 →", "View message →");
    case "chat":
      return tr("查看回复 →", "View reply →");
    case "test":
      return tr("打开任务 →", "Open task →");
    default:
      return tr("点击查看 →", "Click to view →");
  }
}

export function buildApprovalNotificationTarget(
  approval: Pick<ApprovalRequest, "id" | "actionKind" | "rootTaskId" | "channelId" | "agentId" | "detail">,
  channelsById?: ReadonlyMap<string, Pick<Channel, "id" | "parentTaskId">>,
): Record<string, unknown> {
  if (approval.actionKind === "browser_takeover") {
    const tabId = typeof approval.detail?.tabId === "string" && approval.detail.tabId.trim()
      ? approval.detail.tabId.trim()
      : undefined;
    if (tabId) {
      return {
        section: "browser",
        browserTabId: tabId,
        ...(approval.rootTaskId ? { taskId: approval.rootTaskId } : {}),
        ...(approval.channelId ? { channelId: approval.channelId } : {}),
        ...(approval.agentId ? { agentId: approval.agentId } : {}),
        approvalId: approval.id,
      };
    }
  }
  if (approval.rootTaskId) {
    return {
      taskId: approval.rootTaskId,
      approvalId: approval.id,
    };
  }
  const sideChatParentTaskId = resolveApprovalSideChatParentTaskId(approval, channelsById);
  if (sideChatParentTaskId) {
    return {
      taskId: sideChatParentTaskId,
      ...(approval.channelId ? { sideChatChannelId: approval.channelId } : {}),
      approvalId: approval.id,
    };
  }
  if (approval.channelId && !isSideChatChannelId(approval.channelId)) {
    return {
      section: "chat",
      channelId: approval.channelId,
      ...(approval.agentId ? { agentId: approval.agentId } : {}),
      approvalId: approval.id,
    };
  }
  return { section: "inbox", approvalId: approval.id };
}

export function resolveApprovalNotificationTitle(
  actionKind: ApprovalRequest["actionKind"],
): string {
  switch (actionKind) {
    case "owner_escalation":
      return tr("需要你拍板", "Decision needed");
    case "secret_input":
      return tr("需要安全录入", "Secure input needed");
    case "browser_takeover":
      return tr("需要你接管网页", "Browser takeover needed");
    case "plan_approval":
      return tr("方案待你确认", "Plan awaiting review");
    default:
      return tr("需要审批确认", "Approval required");
  }
}

export function buildApprovalNotificationPayload(
  approval: ApprovalRequest,
  ctx?: {
    agentName?: string | null;
    matterTitle?: string | null;
    channelsById?: ReadonlyMap<string, Pick<Channel, "id" | "parentTaskId">>;
  },
): DesktopNotifyInvokePayload {
  const matterTitle = ctx?.matterTitle?.trim() || undefined;
  const sideChat = isSideChatApproval(approval, ctx?.channelsById);
  const contextLabel = sideChat
    ? (matterTitle ? tr("侧边对话 · {name}", "Side Chat · {name}", { name: matterTitle }) : tr("侧边对话", "Side Chat"))
    : matterTitle;
  const displayTitle = formatApprovalDisplayTitle(approval, { contextTitle: matterTitle });
  const engineLabel = typeof approval.detail?.engine === "string" && approval.detail.engine.trim()
    ? approval.detail.engine.trim()
    : (typeof approval.detail?.runtimeName === "string" ? approval.detail.runtimeName.trim() : "");
  const subtitle = [ctx?.agentName?.trim(), contextLabel, engineLabel].filter(Boolean).join(" · ")
    || tr("伙伴执行审批", "Partner execution approval");
  return {
    id: `live-approval:${approval.id}`,
    title: resolveApprovalNotificationTitle(approval.actionKind),
    subtitle,
    body: displayTitle || approval.summary || tr("伙伴正在等待你的确认", "Partner is waiting for your confirmation"),
    target: buildApprovalNotificationTarget(approval, ctx?.channelsById),
  };
}

export function buildMatterTransitionNotification(
  before: TrackedMatterNotificationState | undefined,
  nowMatter: MatterSummary,
): DesktopNotifyInvokePayload | null {
  if (!before) return null;
  const wasActive = ACTIVE_NOTIFICATION_PHASES.has(before.phase);
  const deliveredTs = getMatterDeliveredTimestamp(nowMatter);

  if ((wasActive || before.phase === "needs_boss") && nowMatter.matterPhase === "completed") {
    return {
      id: `matter-done:${nowMatter.task.id}:${deliveredTs}`,
      title: tr("任务已完成", "Task completed"),
      subtitle: nowMatter.task.title,
      body: nowMatter.bossSummary || tr("点击查看交付成果", "Click to view deliverables"),
      target: { taskId: nowMatter.task.id },
    };
  }

  // Check task failure BEFORE needs_boss because failed matters also resolve matterPhase="needs_boss".
  if (
    before.status !== "failed"
    && nowMatter.task.status === "failed"
    && nowMatter.pendingDecisionCount === 0
  ) {
    return {
      id: `matter-failed:${nowMatter.task.id}:${deliveredTs}`,
      title: tr("任务执行失败", "Task failed"),
      subtitle: nowMatter.task.title,
      body: nowMatter.task.error || nowMatter.bossSummary || tr("点击查看报错原因并重试", "Click to view error and retry"),
      target: { taskId: nowMatter.task.id },
    };
  }

  if (before.phase !== "needs_boss" && nowMatter.matterPhase === "needs_boss") {
    // When a live approval exists, live-approval:<id> is the authoritative actionable bubble
    // (with 1-click shortcut buttons). Never emit a duplicate button-less matter-boss bubble.
    if (
      nowMatter.pendingDecisionCount > 0
      || resolveMatterInteractionState(nowMatter) === "awaiting_approval"
    ) {
      return null;
    }
    return {
      id: `matter-boss:${nowMatter.task.id}:${deliveredTs}`,
      title: tr("有事项需要你拍板", "Matter needs your decision"),
      subtitle: nowMatter.task.title,
      body: nowMatter.bossSummary || tr("伙伴正在等待你的确认", "Partner is waiting for your confirmation"),
      target: { taskId: nowMatter.task.id },
    };
  }

  return null;
}

function isMatterStateBubbleKind(kind: DesktopPetBubbleKind): boolean {
  return kind === "task_done" || kind === "task_failed" || kind === "decision";
}

export function enqueuePetBubble(
  queue: readonly DesktopPetNotificationPayload[],
  incoming: DesktopPetNotificationPayload,
  maxSize = DEFAULT_MAX_QUEUE_SIZE,
): DesktopPetNotificationPayload[] {
  const incomingApprovalId = extractBubbleApprovalId(incoming);
  const incomingTaskId = extractBubbleTaskId(incoming);

  // If a generic decision bubble arrives while an actionable live approval for the same task
  // is already queued, suppress the duplicate generic bubble.
  if (
    incoming.kind === "decision"
    && !incomingApprovalId
    && incomingTaskId
    && queue.some((item) => item.kind === "approval" && extractBubbleTaskId(item) === incomingTaskId)
  ) {
    return [...queue];
  }

  const withoutDup = queue.filter((item) => {
    if (item.id === incoming.id) return false;
    if (incomingApprovalId && extractBubbleApprovalId(item) === incomingApprovalId) return false;
    if (
      incoming.kind === "approval"
      && incomingTaskId
      && item.kind === "decision"
      && !extractBubbleApprovalId(item)
      && extractBubbleTaskId(item) === incomingTaskId
    ) {
      return false;
    }
    if (
      incomingTaskId
      && isMatterStateBubbleKind(incoming.kind)
      && isMatterStateBubbleKind(item.kind)
      && extractBubbleTaskId(item) === incomingTaskId
    ) {
      return false;
    }
    return true;
  });
  const incomingSticky = isStickyPetBubble(incoming.kind);

  let next: DesktopPetNotificationPayload[];
  if (incomingSticky) {
    // Urgent approvals / decisions always surface immediately ahead of routine notices.
    next = [incoming, ...withoutDup];
  } else {
    const firstNonStickyIndex = withoutDup.findIndex((item) => !isStickyPetBubble(item.kind));
    if (firstNonStickyIndex === -1) {
      next = [...withoutDup, incoming];
    } else {
      next = [
        ...withoutDup.slice(0, firstNonStickyIndex),
        incoming,
        ...withoutDup.slice(firstNonStickyIndex),
      ];
    }
  }

  return next.slice(0, Math.max(1, maxSize));
}

export function dismissPetBubble(
  queue: readonly DesktopPetNotificationPayload[],
  id: string,
): DesktopPetNotificationPayload[] {
  const next = queue.filter((item) => item.id !== id);
  return next.length === queue.length ? (queue as DesktopPetNotificationPayload[]) : next;
}

export function dismissPetBubblesMatching(
  queue: readonly DesktopPetNotificationPayload[],
  criteria: DesktopPetDismissCriteria | null | undefined,
): DesktopPetNotificationPayload[] {
  if (!criteria || queue.length === 0) return queue as DesktopPetNotificationPayload[];
  const idSet = criteria.ids && criteria.ids.length > 0 ? new Set(criteria.ids) : null;
  const approvalId = criteria.approvalId?.trim() || null;
  const taskId = criteria.taskId?.trim() || null;
  const channelId = criteria.channelId?.trim() || null;
  const browserTabId = criteria.browserTabId?.trim() || null;
  if (!idSet && !approvalId && !taskId && !channelId && !browserTabId) {
    return queue as DesktopPetNotificationPayload[];
  }

  let changed = false;
  const next = queue.filter((bubble) => {
    if (idSet && idSet.has(bubble.id)) {
      changed = true;
      return false;
    }
    if (approvalId && extractBubbleApprovalId(bubble) === approvalId) {
      changed = true;
      return false;
    }
    const bubbleTaskId = extractBubbleTaskId(bubble);
    if (taskId && bubbleTaskId === taskId) {
      changed = true;
      return false;
    }
    if (browserTabId && extractBubbleBrowserTabId(bubble) === browserTabId) {
      changed = true;
      return false;
    }
    if (channelId && !bubbleTaskId && extractBubbleChannelId(bubble) === channelId) {
      changed = true;
      return false;
    }
    return true;
  });
  return changed ? next : (queue as DesktopPetNotificationPayload[]);
}

export function pruneResolvedApprovalBubbles(
  queue: readonly DesktopPetNotificationPayload[],
  liveApprovalIds: ReadonlySet<string>,
  seenLiveApprovalIds: ReadonlySet<string>,
): DesktopPetNotificationPayload[] {
  let changed = false;
  const next = queue.filter((item) => {
    if (item.kind !== "approval") return true;
    const approvalId = extractBubbleApprovalId(item);
    if (!approvalId) return true;
    const wasHydrated = seenLiveApprovalIds.has(approvalId);
    const stillPending = liveApprovalIds.has(approvalId);
    if (wasHydrated && !stillPending) {
      changed = true;
      return false;
    }
    return true;
  });
  return changed ? next : (queue as DesktopPetNotificationPayload[]);
}

export interface ReconcilePetBubbleQueueParams {
  queue: readonly DesktopPetNotificationPayload[];
  mattersById: ReadonlyMap<string, MatterSummary>;
  liveApprovals: readonly ApprovalRequest[];
  seenLiveApprovalIds: ReadonlySet<string>;
  bundleCompleteSeq: number;
  bubbleFreshSeqById?: ReadonlyMap<string, number>;
}

/**
 * Authoritatively reconciles queued pet bubbles against the latest workspace bundle:
 * - Evicts resolved / expired / already-handled approvals (including approvals resolved before first sight once a post-arrival bundle completes).
 * - Evicts redundant `decision` bubbles superseded by live approval bubbles for the same task.
 * - Evicts `decision`, `task_done`, and `task_failed` bubbles once their matter is viewed, closed, shelved, resumed, resolved, or deleted.
 */
export function reconcilePetBubbleQueue(
  params: ReconcilePetBubbleQueueParams,
): DesktopPetNotificationPayload[] {
  const {
    queue,
    mattersById,
    liveApprovals,
    seenLiveApprovalIds,
    bundleCompleteSeq,
    bubbleFreshSeqById,
  } = params;
  if (queue.length === 0) return queue as DesktopPetNotificationPayload[];

  const liveApprovalIds = new Set(liveApprovals.map((ap) => ap.id));
  const liveApprovalTaskIds = new Set<string>();
  for (const ap of liveApprovals) {
    if (ap.rootTaskId) liveApprovalTaskIds.add(ap.rootTaskId);
    if (ap.taskId) liveApprovalTaskIds.add(ap.taskId);
  }
  const queuedLiveApprovalTaskIds = new Set<string>();
  for (const item of queue) {
    if (item.kind !== "approval") continue;
    const apId = extractBubbleApprovalId(item);
    if (apId && !liveApprovalIds.has(apId) && seenLiveApprovalIds.has(apId)) continue;
    const tid = extractBubbleTaskId(item);
    if (tid) queuedLiveApprovalTaskIds.add(tid);
  }

  let changed = false;
  const next = queue.filter((bubble) => {
    const minFreshSeq = bubbleFreshSeqById?.get(bubble.id) ?? 0;
    const isPostArrivalFresh = bundleCompleteSeq > 0 && bundleCompleteSeq >= minFreshSeq;
    const approvalId = extractBubbleApprovalId(bubble);
    const taskId = extractBubbleTaskId(bubble);

    if (bubble.kind === "approval") {
      if (!approvalId) {
        if (isPostArrivalFresh) {
          changed = true;
          return false;
        }
        return true;
      }
      if (!liveApprovalIds.has(approvalId) && (seenLiveApprovalIds.has(approvalId) || isPostArrivalFresh)) {
        changed = true;
        return false;
      }
      return true;
    }

    if (bubble.kind === "decision") {
      if (taskId && queuedLiveApprovalTaskIds.has(taskId)) {
        changed = true;
        return false;
      }
      if (!taskId) {
        return true;
      }
      const matter = mattersById.get(taskId);
      if (!matter) {
        if (isPostArrivalFresh) {
          changed = true;
          return false;
        }
        return true;
      }
      const hasLiveApproval = liveApprovalTaskIds.has(taskId);
      if (!hasLiveApproval) {
        const state = resolveMatterInteractionState(matter, { pendingApprovalCount: 0 });
        if (
          (state === "closed" || state === "waiting" || state === "in_progress")
          && (isPostArrivalFresh || matter.task.updatedAt >= bubble.createdAt)
        ) {
          changed = true;
          return false;
        }
        if (matter.matterPhase !== "needs_boss" && isPostArrivalFresh) {
          changed = true;
          return false;
        }
        if ((matter.lastViewedAt ?? 0) >= bubble.createdAt) {
          changed = true;
          return false;
        }
        if (isPostArrivalFresh && !isMatterUnseen(matter)) {
          changed = true;
          return false;
        }
      }
      return true;
    }

    if (bubble.kind === "task_done" || bubble.kind === "task_failed") {
      if (!taskId) return true;
      const matter = mattersById.get(taskId);
      if (!matter) {
        if (isPostArrivalFresh) {
          changed = true;
          return false;
        }
        return true;
      }
      const state = resolveMatterInteractionState(matter);
      if (
        (state === "closed" || state === "waiting" || state === "in_progress")
        && (isPostArrivalFresh || matter.task.updatedAt >= bubble.createdAt)
      ) {
        changed = true;
        return false;
      }
      if ((matter.lastViewedAt ?? 0) >= bubble.createdAt) {
        changed = true;
        return false;
      }
      if (state === "needs_review" && isPostArrivalFresh && !isMatterUnseen(matter)) {
        changed = true;
        return false;
      }
      return true;
    }

    return true;
  });

  return changed ? next : (queue as DesktopPetNotificationPayload[]);
}

export const DESKTOP_PET_MIN_SIZE = 64;
export const DESKTOP_PET_DEFAULT_SIZE = 92;
export const DESKTOP_PET_MAX_SIZE = 156;
export const DESKTOP_PET_SIZE_STEP = 4;

export const DESKTOP_PET_SIZE_PRESETS = [
  { id: "sm", get label(): string { return tr("小", "S"); }, size: 72 },
  { id: "md", get label(): string { return tr("中", "M"); }, size: 92 },
  { id: "lg", get label(): string { return tr("大", "L"); }, size: 118 },
  { id: "xl", get label(): string { return tr("超大", "XL"); }, size: 144 },
] as const;

export function clampDesktopPetSize(size?: number | null): number {
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) {
    return DESKTOP_PET_DEFAULT_SIZE;
  }
  return Math.round(Math.min(DESKTOP_PET_MAX_SIZE, Math.max(DESKTOP_PET_MIN_SIZE, size)));
}

export function resolveDesktopPetCompactSize(petSize?: number | null): {
  width: number;
  height: number;
  anchorWidth: number;
  petSize: number;
} {
  const clamped = clampDesktopPetSize(petSize);
  const anchorWidth = Math.max(100, clamped + 8);
  return {
    width: anchorWidth + 32,
    height: clamped + 50,
    anchorWidth,
    petSize: clamped,
  };
}

export function resolvePetExpandedWindowSize(petSize?: number | null): {
  width: number;
  height: number;
} {
  const compact = resolveDesktopPetCompactSize(petSize);
  const extraPetH = compact.height - 142;
  return {
    width: Math.max(396, compact.width + 16),
    height: Math.min(600, Math.max(420, 488 + extraPetH)),
  };
}

export function resolvePetBubbleWindowSize(params: {
  queueLength: number;
  hasInlineActions: boolean;
  fanned: boolean;
  petSize?: number | null;
}): { width: number; height: number } {
  const compact = resolveDesktopPetCompactSize(params.petSize);
  const extraPetH = compact.height - 142;
  const count = Math.max(0, params.queueLength);
  let baseWidth: number;
  let baseHeight: number;
  if (params.fanned && count > 1) {
    baseWidth = 356;
    baseHeight = count === 2 ? (params.hasInlineActions ? 436 : 404) : 488;
  } else if (count > 1) {
    const stackLift = count >= 3 ? 22 : 12;
    baseWidth = params.hasInlineActions ? 356 : 344;
    baseHeight = (params.hasInlineActions ? 312 : 274) + stackLift;
  } else {
    baseWidth = params.hasInlineActions ? 356 : 344;
    baseHeight = params.hasInlineActions ? 312 : 274;
  }
  return {
    width: Math.max(baseWidth, compact.width + 16),
    height: Math.min(600, Math.max(220, baseHeight + extraPetH)),
  };
}

export function resolveApprovalDisplayOptions(approval: ApprovalRequest): DecisionOption[] {
  // These requests need the workspace card rather than a clipped notification preview.
  if (approval.actionKind === "secret_input" || requiresFullApprovalDetails(approval)) {
    return [];
  }
  const rawOpts: DecisionOption[] = Array.isArray(approval.options) && approval.options.length > 0
    ? approval.options
    : [];
  const isConnectorExternalSend = approval.actionKind === "external_send"
    && typeof approval.detail?.endpointId === "string"
    && Boolean(approval.detail.endpointId.trim())
    && typeof approval.detail?.externalChatId === "string"
    && Boolean(approval.detail.externalChatId.trim());
  const enrichedOpts: DecisionOption[] = isConnectorExternalSend
    && rawOpts.length > 0
    && !rawOpts.some((opt) => opt.id === "approve_and_auto_send")
    ? [
        ...rawOpts.filter((opt) => !isRejectApprovalOption(opt)),
        { id: "approve_and_auto_send", label: tr("批准并以后自动发送", "Approve & auto-send from now on"), tone: "default" },
        ...rawOpts.filter((opt) => isRejectApprovalOption(opt)),
      ]
    : rawOpts;

  const constructive = enrichedOpts.filter((opt) => !isRejectApprovalOption(opt));
  const rejects = enrichedOpts.filter((opt) => isRejectApprovalOption(opt));
  const hasExplicitPrimary = constructive.some((opt) => opt.tone === "primary");
  const orderedConstructive = [
    ...constructive.filter((opt) => opt.recommended === true),
    ...constructive.filter((opt) => opt.recommended !== true && opt.tone === "primary"),
    ...constructive.filter((opt) => opt.recommended !== true && opt.tone !== "primary"),
  ].map((opt) => (
    !hasExplicitPrimary && opt.recommended === true
      ? { ...opt, tone: "primary" as const }
      : opt
  ));

  if (orderedConstructive.length + rejects.length <= 3) {
    return [...orderedConstructive, ...rejects];
  }
  if (rejects.length > 0) {
    // Always preserve a reject/cancel button in the 3-button compact pet layout.
    return [...orderedConstructive.slice(0, 2), rejects[0]!];
  }
  return orderedConstructive.slice(0, 3);
}
