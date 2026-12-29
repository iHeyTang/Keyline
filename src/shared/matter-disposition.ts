import type {
  InboxItem,
  MatterDisposition,
  MatterInteractionState,
  MatterSummary,
  MatterWaitingMeta,
} from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";
import { MATTER_PHASE_META } from "./matter-phase-meta.ts";

export type { MatterInteractionState };

export interface MatterInteractionContext {
  /** Live pending approval count rendered in the current view (e.g. `pendingDecisions.length`). Falls back to `matter.pendingDecisionCount`. */
  pendingApprovalCount?: number;
  /** Live in-flight turn flag from `MatterXray` or active followup detection. */
  hasActiveLeadTurn?: boolean;
}

const ACTIVE_MATTER_PHASES = new Set([
  "triaged",
  "planning",
  "running",
  "recovering",
  "finalizing",
]);

/**
 * Resolves the single mutually exclusive user-facing interaction state for a Matter:
 * - `awaiting_approval`: mid-run pause awaiting permission, secret input, browser takeover,
 *   or an explicit decision card (only shows approval dock; never shows review/closing actions).
 * - `needs_review`: turn ended with no pending approvals; ready for review, follow-up, or closing.
 * - `waiting`: explicitly snoozed / waiting on a timer or dependency.
 * - `in_progress`: actively running autonomously.
 * - `closed`: completed and closed, or cancelled.
 */
export function hasActiveWakeAsyncCommands(matter: MatterSummary): boolean {
  return Boolean(matter.activeAsyncCommands?.some((c) => c.wakeOnComplete));
}

export function hasActiveWakeAsyncSubagents(matter: MatterSummary): boolean {
  return Boolean(matter.activeAsyncSubagents?.some((s) => s.wakeOnComplete));
}

export function hasActiveWakeupWatches(matter: MatterSummary): boolean {
  return Boolean(matter.activeWakeupWatches?.some((w) => w.status === "active"));
}

export function resolveMatterInteractionState(
  matter: MatterSummary,
  ctx?: MatterInteractionContext,
): MatterInteractionState {
  if (matter.matterPhase === "cancelled") {
    return "closed";
  }
  const pendingApprovals = ctx?.pendingApprovalCount ?? matter.pendingDecisionCount;
  if (pendingApprovals > 0) {
    return "awaiting_approval";
  }
  if (matter.disposition === "needs_action" && matter.task.waitingMeta?.lockedRuntimeTaskId) {
    return "needs_review";
  }
  if (
    ctx?.hasActiveLeadTurn
    || ACTIVE_MATTER_PHASES.has(matter.matterPhase)
    || hasActiveWakeAsyncCommands(matter)
    || hasActiveWakeAsyncSubagents(matter)
    || hasActiveWakeupWatches(matter)
  ) {
    return "in_progress";
  }
  if (matter.disposition === "closed") {
    return "closed";
  }
  if (matter.disposition === "waiting") {
    return "waiting";
  }
  if (matter.disposition === "in_progress") {
    return "in_progress";
  }
  return "needs_review";
}

/**
 * Only finished/reviewable or snoozed matters can be marked complete;
 * mid-run permission pauses (`awaiting_approval`) and active runs (`in_progress`) cannot.
 */
export function canMarkMatterComplete(state: MatterInteractionState): boolean {
  return state === "needs_review" || state === "waiting";
}

// Legacy compatibility helper kept for callers; partner creation flow has been removed in Single Partner mode.
export function isPartnerSetupPending(_matter: MatterSummary): boolean {
  return false;
}

/**
 * Only post-turn reviewable matters (`needs_review`) can be shelved into `waiting`;
 * already-shelved matters edit wait conditions instead of re-shelving.
 */
export function canShelveMatter(state: MatterInteractionState): boolean {
  return state === "needs_review";
}

export function resolveMatterDisposition(matter: MatterSummary): MatterDisposition {
  const state = resolveMatterInteractionState(matter);
  if (state === "awaiting_approval" || state === "needs_review") return "needs_action";
  return state;
}

export function getMatterDeliveredTimestamp(matter: MatterSummary): number {
  return matter.lastDeliveredAt ?? matter.task.finishedAt ?? matter.task.updatedAt;
}

/**
 * True only for finished-turn `needs_review` matters whose latest delivery has not yet been viewed.
 * Mid-run `awaiting_approval` matters are NOT review deliveries and must never mark/unmark as viewed.
 */
export function isMatterUnseen(matter: MatterSummary): boolean {
  if (resolveMatterInteractionState(matter) !== "needs_review") return false;
  const viewedAt = matter.lastViewedAt ?? 0;
  const deliveredAt = getMatterDeliveredTimestamp(matter);
  return viewedAt < deliveredAt;
}

export function isMatterViewedPending(matter: MatterSummary): boolean {
  if (resolveMatterInteractionState(matter) !== "needs_review") return false;
  return !isMatterUnseen(matter);
}

/** Apply the host's schedule projection to cached workspace entities. */
export function selectTaskRailMatters(matters: readonly MatterSummary[]): MatterSummary[] {
  const latestByRule = new Map<string, { id: string; at: number }>();
  const candidates = new Map<string, string>();
  for (const matter of matters) {
    const { task } = matter;
    if (!task.scheduleListMode || !task.scheduleId || task.scheduledAt === undefined) continue;
    if (matter.matterPhase !== "completed" || task.status !== "completed" || matter.pendingStagedActionCount) continue;
    const state = resolveMatterInteractionState(matter);
    if (state !== "needs_review" && state !== "closed") continue;
    const key = JSON.stringify([task.orgId, task.scheduleId]);
    candidates.set(task.id, key);
    if (task.scheduleListMode === "quiet") continue;
    const latest = latestByRule.get(key);
    if (!latest || task.scheduledAt > latest.at || (task.scheduledAt === latest.at && task.id > latest.id)) {
      latestByRule.set(key, { id: task.id, at: task.scheduledAt });
    }
  }
  return matters.filter(({ task }) => {
    const key = candidates.get(task.id);
    return key === undefined || latestByRule.get(key)?.id === task.id;
  });
}

export function partitionMyTurnMatters(matters: readonly MatterSummary[]): {
  awaitingApproval: MatterSummary[];
  unseen: MatterSummary[];
  viewedPending: MatterSummary[];
  allMyTurn: MatterSummary[];
} {
  const awaitingApproval: MatterSummary[] = [];
  const unseen: MatterSummary[] = [];
  const viewedPending: MatterSummary[] = [];
  for (const m of matters) {
    const state = resolveMatterInteractionState(m);
    if (state === "awaiting_approval") {
      awaitingApproval.push(m);
    } else if (state === "needs_review") {
      if (isMatterUnseen(m)) unseen.push(m);
      else viewedPending.push(m);
    }
  }
  const sortByReviewUrgencyAndRecency = (a: MatterSummary, b: MatterSummary) => {
    const aUrgent = (a.matterPhase === "needs_boss" || a.matterPhase === "interrupted") ? 0 : 1;
    const bUrgent = (b.matterPhase === "needs_boss" || b.matterPhase === "interrupted") ? 0 : 1;
    if (aUrgent !== bUrgent) return aUrgent - bUrgent;
    return getMatterDeliveredTimestamp(b) - getMatterDeliveredTimestamp(a);
  };
  awaitingApproval.sort((a, b) => getMatterDeliveredTimestamp(b) - getMatterDeliveredTimestamp(a));
  unseen.sort(sortByReviewUrgencyAndRecency);
  viewedPending.sort(sortByReviewUrgencyAndRecency);
  return {
    awaitingApproval,
    unseen,
    viewedPending,
    allMyTurn: [...awaitingApproval, ...unseen, ...viewedPending],
  };
}

export function getMatterAutomationRuleKeyOrNull(
  matter: Pick<MatterSummary, "task"> & Partial<Pick<MatterSummary, "signalOrigin">>,
): string | null {
  if (matter.signalOrigin?.flowId) {
    return `signal_flow:${matter.signalOrigin.flowId}`;
  }
  const src = matter.task.automationSource
    ?? (matter.task.scheduleId ? { kind: "schedule" as const, ruleId: matter.task.scheduleId } : null);
  return src ? `${src.kind}:${src.ruleId}` : null;
}

export function isAutomatedMatter(
  matter: Pick<MatterSummary, "task"> & Partial<Pick<MatterSummary, "signalOrigin">>,
): boolean {
  return Boolean(matter.signalOrigin?.flowId || matter.task.automationSource || matter.task.scheduleId);
}

/**
 * Automated runs (schedules, folder/repo watchers, signal flows) stay out of the
 * primary manual task list until the user intervenes with a follow-up (which
 * promotes the matter into the main working set).
 */
export function isCollapsedAutomationMatter(
  matter: Pick<MatterSummary, "task" | "userIntervened"> & Partial<Pick<MatterSummary, "signalOrigin">>,
): boolean {
  if (matter.userIntervened) return false;
  return isAutomatedMatter(matter);
}

export interface TaskRailAutomatedSummary {
  total: number;
  decisionCount: number;
  interruptedCount: number;
  urgentCount: number;
  newReplyCount: number;
  viewedPendingCount: number;
  inProgressCount: number;
  /** Completed `needs_review` automated matters safe for one-click batch confirmation. */
  reviewableCompletedIds: string[];
  hasUrgent: boolean;
  topTone: MatterSidebarStatusTone | null;
}

export function splitTaskRailActiveMatters(
  activeOrdered: readonly MatterSummary[],
  options?: {
    /** When provided, only automated runs whose rule key is represented in the bottom pane are separated out of primary. */
    collapsedRuleKeys?: ReadonlySet<string>;
  },
): {
  primary: MatterSummary[];
  automated: MatterSummary[];
  automatedSummary: TaskRailAutomatedSummary;
} {
  const primary: MatterSummary[] = [];
  const automated: MatterSummary[] = [];
  let decisionCount = 0;
  let interruptedCount = 0;
  let newReplyCount = 0;
  let viewedPendingCount = 0;
  let inProgressCount = 0;
  const reviewableCompletedIds: string[] = [];

  for (const matter of activeOrdered) {
    const ruleKey = getMatterAutomationRuleKeyOrNull(matter);
    const shouldCollapse = isCollapsedAutomationMatter(matter)
      && (!options?.collapsedRuleKeys || (ruleKey !== null && options.collapsedRuleKeys.has(ruleKey)));
    if (!shouldCollapse) {
      primary.push(matter);
      continue;
    }
    automated.push(matter);
    const state = resolveMatterInteractionState(matter);
    if (state === "awaiting_approval") {
      decisionCount += 1;
    } else if (state === "in_progress") {
      inProgressCount += 1;
    } else if (state === "needs_review") {
      if (matter.matterPhase === "needs_boss") {
        decisionCount += 1;
      } else if (matter.matterPhase === "interrupted") {
        interruptedCount += 1;
      } else {
        if (isMatterUnseen(matter)) newReplyCount += 1;
        else viewedPendingCount += 1;
        if (matter.matterPhase === "completed" && !isPartnerSetupPending(matter)) {
          reviewableCompletedIds.push(matter.task.id);
        }
      }
    }
  }

  const urgentCount = decisionCount + interruptedCount;
  const topTone = automated.length > 0 ? resolveMatterSidebarStatus(automated[0]!).statusTone : null;

  return {
    primary,
    automated,
    automatedSummary: {
      total: automated.length,
      decisionCount,
      interruptedCount,
      urgentCount,
      newReplyCount,
      viewedPendingCount,
      inProgressCount,
      reviewableCompletedIds,
      hasUrgent: urgentCount > 0,
      topTone,
    },
  };
}

/**
 * Partitions and sorts matters for the Tasks left rail by user-attention priority:
 * 1. `awaiting_approval` (mid-run permission/input/decision pauses, always pinned first)
 * 2. `needs_review` (unseen urgent -> unseen normal -> seen urgent -> seen normal)
 * 3. `in_progress` (autonomous background work needing no immediate user attention sits at the bottom of active tasks, newest updatedAt first)
 * 4. `waiting` (separate collapsible Shelved drawer, soonest scheduled wakeAt first, unset last)
 * 5. `closed` (separate collapsible Completed drawer, newest closedAt/updatedAt first)
 */
export function partitionTaskRailMatters(matters: readonly MatterSummary[]): {
  myTurn: ReturnType<typeof partitionMyTurnMatters>;
  waiting: MatterSummary[];
  inProgress: MatterSummary[];
  activeOrdered: MatterSummary[];
  openOrdered: MatterSummary[];
  closed: MatterSummary[];
} {
  const myTurn = partitionMyTurnMatters(matters);
  const waiting: MatterSummary[] = [];
  const inProgress: MatterSummary[] = [];
  const closed: MatterSummary[] = [];
  for (const m of matters) {
    const state = resolveMatterInteractionState(m);
    if (state === "waiting") waiting.push(m);
    else if (state === "in_progress") inProgress.push(m);
    else if (state === "closed") closed.push(m);
  }
  waiting.sort(
    (a, b) => (a.waitingMeta?.wakeAt ?? Number.MAX_SAFE_INTEGER) - (b.waitingMeta?.wakeAt ?? Number.MAX_SAFE_INTEGER),
  );
  inProgress.sort((a, b) => b.task.updatedAt - a.task.updatedAt);
  closed.sort((a, b) => (b.closedAt ?? b.task.updatedAt) - (a.closedAt ?? a.task.updatedAt));
  return {
    myTurn,
    waiting,
    inProgress,
    activeOrdered: [...myTurn.allMyTurn, ...inProgress],
    openOrdered: [...myTurn.allMyTurn, ...waiting, ...inProgress],
    closed,
  };
}

/**
 * Whether a pending inbox item should surface as a standalone urgent item
 * (external task-rail row, tray urgent badge, or desktop pet alert):
 * - Pending `decision` items (approvals / escalations)
 *
 * Legacy `plan_review` items are retired and never surface as urgent alerts.
 */
export function isActionableUrgentInboxItem(
  item: Pick<InboxItem, "kind" | "status" | "rootTaskId">,
): boolean {
  if (item.status !== "pending") return false;
  if (item.kind === "decision") return true;
  return false;
}

/**
 * Pending inbox items (approvals) that originate outside a top-level Matter
 * (e.g. external outbound approval or partner direct chat approval).
 */
export function selectExternalPendingInboxItems(
  inboxItems: readonly InboxItem[],
  matters: readonly MatterSummary[],
): InboxItem[] {
  const excludedMatterIds = new Set(
    matters
      .filter((m) => {
        if (isCollapsedAutomationMatter(m)) return true;
        const s = resolveMatterInteractionState(m);
        return s === "awaiting_approval" || s === "needs_review";
      })
      .map((m) => m.task.id),
  );
  return inboxItems.filter((item) => {
    if (!isActionableUrgentInboxItem(item)) return false;
    if (item.rootTaskId && excludedMatterIds.has(item.rootTaskId)) return false;
    return true;
  });
}

/**
 * Total badge count on the primary "任务" navigation item:
 * counts matters awaiting approval or review (both unseen and viewed-pending)
 * plus any standalone non-matter pending approvals/plan reviews.
 * When `excludeCollapsedAutomations` is true (desktop sidebar where "自动化" is a peer primary nav),
 * routine automation runs owned by Automations are excluded to prevent double-counting.
 */
export function computeTasksNavBadgeSummary(
  matters: readonly MatterSummary[],
  inboxItems: readonly InboxItem[],
  options?: { excludeCollapsedAutomations?: boolean },
): {
  total: number;
  decisionCount: number;
  newReplyCount: number;
  awaitingApprovalCount: number;
  unseenCount: number;
  viewedPendingCount: number;
  externalPendingCount: number;
  hasUrgent: boolean;
} {
  const badgeMatters = options?.excludeCollapsedAutomations
    ? matters.filter((m) => !isCollapsedAutomationMatter(m))
    : matters;
  const { awaitingApproval, unseen, viewedPending } = partitionMyTurnMatters(badgeMatters);
  const externalPending = selectExternalPendingInboxItems(inboxItems, matters);
  const hasUrgent = externalPending.length > 0
    || awaitingApproval.length > 0
    || unseen.some((m) => m.matterPhase === "needs_boss" || m.matterPhase === "interrupted")
    || viewedPending.some((m) => m.matterPhase === "needs_boss");
  const decisionCount = externalPending.length + awaitingApproval.length
    + unseen.filter((m) => m.matterPhase === "needs_boss").length
    + viewedPending.filter((m) => m.matterPhase === "needs_boss").length;
  const newReplyCount = unseen.filter((m) => m.matterPhase === "completed").length;
  return {
    total: awaitingApproval.length + unseen.length + viewedPending.length + externalPending.length,
    decisionCount,
    newReplyCount,
    awaitingApprovalCount: awaitingApproval.length,
    unseenCount: awaitingApproval.length + unseen.length + externalPending.length,
    viewedPendingCount: viewedPending.length,
    externalPendingCount: externalPending.length,
    hasUrgent,
  };
}

/** Show actionable counts first. A read result still stays in the list until handled. */
export function formatTasksAttentionCounts(
  { total, decisionCount, newReplyCount }: ReturnType<typeof computeTasksNavBadgeSummary>,
  compact = false,
): string {
  const labels: string[] = [];
  if (decisionCount) labels.push(tr("{n} 待确认", "{n} to confirm", { n: decisionCount }));
  if (newReplyCount) labels.push(tr("{n} 新回复", "{n} new", { n: newReplyCount }));
  const rest = total - decisionCount - newReplyCount;
  if (rest > 0 && (!compact || !labels.length)) labels.push(tr("{n} 待处理", "{n} pending", { n: rest }));
  return labels.join(" · ");
}

export interface ProjectNavActivitySummary {
  tone: MatterSidebarStatusTone;
  counts: Map<MatterStatusIconKind, number>;
}

export interface AutomationRuleActivitySummary extends ProjectNavActivitySummary {
  iconKind: MatterStatusIconKind;
  total: number;
  /** Canonical attention-priority rank from `partitionTaskRailMatters().activeOrdered`. */
  priorityRank: number;
}

/**
 * Computes per-automation-rule live status matching the exact task-rail priority and
 * status icon/color grammar (`decision` / `interrupted` -> `unseen_reply` -> `seen_pending` -> `in_progress`).
 */
export function computeAutomationRuleActivityMap(
  matters: readonly MatterSummary[],
  options?: { excludePromoted?: boolean },
): Map<string, AutomationRuleActivitySummary> {
  const result = new Map<string, AutomationRuleActivitySummary>();
  const ordered = partitionTaskRailMatters(matters).activeOrdered;
  for (let i = 0; i < ordered.length; i += 1) {
    const matter = ordered[i]!;
    if (options?.excludePromoted && matter.userIntervened) continue;
    const ruleKey = getMatterAutomationRuleKeyOrNull(matter);
    if (!ruleKey) continue;
    const { iconKind, statusTone } = resolveMatterSidebarStatus(matter);
    let summary = result.get(ruleKey);
    if (!summary) {
      summary = {
        iconKind,
        tone: statusTone,
        total: 0,
        priorityRank: i,
        counts: new Map(),
      };
      result.set(ruleKey, summary);
    }
    summary.total += 1;
    summary.counts.set(iconKind, (summary.counts.get(iconKind) ?? 0) + 1);
  }
  return result;
}

/** The first active row per project determines the dot. Read and unread urgent rows
 * share a tone but have different positions in the rail, so never rank colors. */
export function computeProjectNavActivityMap(
  matters: readonly MatterSummary[],
): Map<string, ProjectNavActivitySummary> {
  const result = new Map<string, ProjectNavActivitySummary>();
  for (const matter of partitionTaskRailMatters(matters).activeOrdered) {
    // Collapsed automation runs live exclusively in the peer top-level Automations workspace,
    // so they must not light up Space sidebar dots unless explicitly promoted by user intervention.
    if (isCollapsedAutomationMatter(matter)) continue;
    const projectId = matter.task.projectId;
    if (!projectId) continue;
    const { iconKind, statusTone } = resolveMatterSidebarStatus(matter);
    let summary = result.get(projectId);
    if (!summary) {
      summary = { tone: statusTone, counts: new Map() };
      result.set(projectId, summary);
    }
    summary.counts.set(iconKind, (summary.counts.get(iconKind) ?? 0) + 1);
  }
  return result;
}

export function formatProjectNavStatusSummary(
  summary?: ProjectNavActivitySummary,
): string {
  if (!summary) return "";
  const parts: string[] = [];
  // Map iteration preserves the rail order, so the first count explains the dot.
  for (const [kind, count] of summary.counts) {
    switch (kind) {
      case "decision": parts.push(tr("{count} 项待确认", "{count} to confirm", { count })); break;
      case "interrupted": parts.push(tr("{count} 项已中断", "{count} interrupted", { count })); break;
      case "unseen_reply": parts.push(tr("{count} 项新回复", "{count} new", { count })); break;
      case "seen_pending": parts.push(tr("{count} 项已看未处理", "{count} pending action", { count })); break;
      case "in_progress": parts.push(tr("{count} 项推进中", "{count} in progress", { count })); break;
      case "waiting": parts.push(tr("{count} 项等待电脑上线", "{count} waiting for computer", { count })); break;
    }
  }
  return parts.join(" · ");
}

export function getMatterCurrentStateLine(matter: MatterSummary): string {
  if (resolveMatterInteractionState(matter) === "awaiting_approval") {
    return tr(
      "执行暂停，等待你的授权或确认后继续",
      "Paused, waiting for your approval or confirmation to continue",
    );
  }
  const fromBoss = matter.bossSummary?.trim();
  if (fromBoss) return fromBoss;
  if (hasActiveWakeAsyncSubagents(matter)) {
    const wakeSubagents = matter.activeAsyncSubagents!.filter((s) => s.wakeOnComplete);
    return wakeSubagents.length === 1
      ? tr(
          "正在后台执行 {engine} 子代理：{title}（完成后自动续跑）",
          "Running {engine} sub-agent in background: {title} (auto-resumes when done)",
          { engine: wakeSubagents[0]!.providerName, title: wakeSubagents[0]!.title },
        )
      : tr(
          "正在后台执行 {count} 个跨引擎子代理（完成后自动续跑）",
          "Running {count} sub-agents in background (auto-resumes when done)",
          { count: wakeSubagents.length },
        );
  }
  if (hasActiveWakeAsyncCommands(matter)) {
    const wakeCmds = matter.activeAsyncCommands!.filter((c) => c.wakeOnComplete);
    return wakeCmds.length === 1
      ? tr(
          "正在后台执行命令：{label}（完成后自动续跑）",
          "Running command in background: {label} (auto-resumes when done)",
          { label: wakeCmds[0]!.label },
        )
      : tr(
          "正在后台执行 {count} 项命令（完成后自动续跑）",
          "Running {count} commands in background (auto-resumes when done)",
          { count: wakeCmds.length },
        );
  }
  if (hasActiveWakeupWatches(matter)) {
    const watches = matter.activeWakeupWatches!.filter((w) => w.status === "active");
    if (watches.length === 1) {
      const only = watches[0]!;
      const activeTriggerCount = (only.triggers ?? []).filter((t) => t.status === "active").length;
      return activeTriggerCount > 1
        ? tr(
            "等待唤醒中：{label}（{count} 路监听，命中后自动续跑）",
            "Waiting to wake: {label} ({count} triggers, auto-resumes when matched)",
            { label: only.label, count: activeTriggerCount },
          )
        : tr(
            "等待唤醒中：{label}（命中后自动续跑）",
            "Waiting to wake: {label} (auto-resumes when triggered)",
            { label: only.label },
          );
    }
    return tr(
      "等待唤醒中（{count} 项监听，命中后自动续跑）",
      "Waiting to wake ({count} active watches, auto-resumes when triggered)",
      { count: watches.length },
    );
  }
  if (matter.matterPhase === "completed") {
    return tr("本轮交付已完成，待你确认", "This round is delivered and ready for your review");
  }
  if (matter.matterPhase === "stopped") {
    return tr("已停止当前回复，可继续补充或重试", "Reply stopped; add details or retry anytime");
  }
  if (matter.matterPhase === "needs_boss") {
    return tr("任务遇到阻塞，待你确认处理方式", "Task is blocked and needs your guidance");
  }
  if (matter.matterPhase === "interrupted") {
    return tr("任务已中断，已有进展已保留", "Task interrupted; existing progress is saved");
  }
  return tr("负责人正在推进执行", "Owner is actively working on this");
}

export function formatWakeClockLabel(wakeAt: number, now = Date.now()): string {
  const target = new Date(wakeAt);
  const current = new Date(now);
  const hh = String(target.getHours()).padStart(2, "0");
  const mm = String(target.getMinutes()).padStart(2, "0");
  const sameDay = target.getFullYear() === current.getFullYear()
    && target.getMonth() === current.getMonth()
    && target.getDate() === current.getDate();
  if (sameDay) return tr("今天 {hh}:{mm}", "Today {hh}:{mm}", { hh, mm });
  const tomorrow = new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1);
  const isTomorrow = target.getFullYear() === tomorrow.getFullYear()
    && target.getMonth() === tomorrow.getMonth()
    && target.getDate() === tomorrow.getDate();
  if (isTomorrow) return tr("明天 {hh}:{mm}", "Tomorrow {hh}:{mm}", { hh, mm });
  return `${target.getMonth() + 1}/${target.getDate()} ${hh}:${mm}`;
}

export function formatWaitingSummary(
  meta: MatterWaitingMeta | undefined,
  mattersById: Map<string, MatterSummary>,
  now = Date.now(),
): string {
  if (!meta) return tr("已搁置，等待后续继续", "Shelved, waiting to resume later");
  const parts: string[] = [];
  if (meta.waitForMatterIds && meta.waitForMatterIds.length > 0) {
    const names = meta.waitForMatterIds.map((id) => {
      const m = mattersById.get(id);
      return m
        ? tr("「{title}」", "\"{title}\"", { title: m.task.title })
        : tr("前置任务", "prerequisite task");
    });
    const joinedNames = names.join(tr("、", ", "));
    parts.push(
      meta.onWakeAction === "auto_resume"
        ? tr("等 {names} 完成后自动续跑", "Auto-resume after {names} completes", { names: joinedNames })
        : tr("等 {names} 完成后提醒", "Notify after {names} completes", { names: joinedNames }),
    );
  }
  if (meta.wakeAt) {
    const clock = formatWakeClockLabel(meta.wakeAt, now);
    parts.push(
      meta.onWakeAction === "auto_resume"
        ? tr("{clock} 自动续跑", "Auto-resume at {clock}", { clock })
        : tr("{clock} 提醒", "Notify at {clock}", { clock }),
    );
  }
  if (meta.reason?.trim()) {
    parts.push(meta.reason.trim());
  }
  return parts.join(" · ") || tr("已搁置，等待后续继续", "Shelved, waiting to resume later");
}

export type MatterStatusIconKind =
  | "closed"
  | "cancelled"
  | "decision"
  | "interrupted"
  | "unseen_reply"
  | "seen_pending"
  | "shelved"
  | "waiting"
  | "in_progress";

/**
 * Resolves a single canonical status icon for a Matter row in the Tasks rail,
 * combining disposition, phase, pending decisions, and unseen reply state so a
 * row never stacks a separate unread dot next to a contradictory status glyph.
 */
export function resolveMatterStatusIconKind(
  matter: MatterSummary,
  ctx?: MatterInteractionContext,
): MatterStatusIconKind {
  if (matter.task.cloudQueued) return "waiting";
  const state = resolveMatterInteractionState(matter, ctx);
  if (state === "closed") {
    return matter.matterPhase === "cancelled" ? "cancelled" : "closed";
  }
  if (state === "waiting") {
    // The waiting disposition is a user pause. Keep the clock for queue receipts.
    return "shelved";
  }
  if (state === "in_progress") {
    return "in_progress";
  }
  if (state === "awaiting_approval") {
    return "decision";
  }
  if (matter.matterPhase === "interrupted") {
    return "interrupted";
  }
  if (matter.matterPhase === "needs_boss") {
    return "decision";
  }
  return isMatterUnseen(matter) ? "unseen_reply" : "seen_pending";
}

export type MatterSidebarStatusTone = "busy" | "ready" | "warn" | "purple" | "done" | "muted";

export interface MatterSidebarStatusPresentation {
  iconKind: MatterStatusIconKind;
  iconTone: MatterSidebarStatusTone;
  /** Short pill shown in task lists (null for closed/archived rows). */
  railTag: { label: string; tone: Exclude<MatterSidebarStatusTone, "done"> } | null;
  /** Concise status label for compact metadata & preview badges. */
  statusLabel: string;
  /** Canonical semantic tone for pills/dots representing this matter's state. */
  statusTone: MatterSidebarStatusTone;
  /** Background activity shown when the task has no work ready or in flight. */
  backgroundActivity?: "command" | "subagent" | "wakeup";
}

/**
 * Resolves the canonical sidebar status presentation (icon, tone, tag, label) shared across
 * the Tasks left rail, Partner right Tasks sidebar, and Task header badge from `MatterInteractionState`:
 * - `awaiting_approval` -> bright amber ("warn", 「待确认」) — mid-run permission/input/decision pause
 * - `needs_review`:
 *   - interrupted -> bright amber ("warn", 「已中断」)
 *   - blocked (`needs_boss` with no live approval) -> bright amber ("warn", 「待确认」)
 *   - unseen -> bright green ("ready", 「新回复」)
 *   - seen -> bright purple ("purple", 「已看未处理」)
 * - `waiting` -> faint neutral gray ("muted", 「已搁置」)
 * - `in_progress` -> fixed bright blue ("busy", 「推进中」/ phaseLabel)
 * - `closed` -> calm neutral gray checkmark ("done", 「已完成」) or dash ("muted", 「已终止」)
 */
export function resolveMatterSidebarStatus(
  matter: MatterSummary,
  phaseLabel = (MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running).label,
  ctx?: MatterInteractionContext,
): MatterSidebarStatusPresentation {
  const iconKind = resolveMatterStatusIconKind(matter, ctx);
  if (iconKind === "waiting") {
    const label = tr("等待电脑上线", "Waiting for computer");
    return {
      iconKind, iconTone: "muted", railTag: { label, tone: "muted" },
      statusLabel: label, statusTone: "muted",
    };
  }
  const state = resolveMatterInteractionState(matter, ctx);

  if (state === "closed") {
    if (matter.matterPhase === "cancelled") {
      return {
        iconKind,
        iconTone: "muted",
        railTag: null,
        statusLabel: tr("已终止", "Terminated"),
        statusTone: "muted",
      };
    }
    return {
      iconKind,
      iconTone: "done",
      railTag: null,
      statusLabel: tr("已完成", "Completed"),
      statusTone: "done",
    };
  }
  if (state === "waiting") {
    const shelvedLabel = tr("已搁置", "Shelved");
    return {
      iconKind,
      iconTone: "muted",
      railTag: { label: shelvedLabel, tone: "muted" },
      statusLabel: shelvedLabel,
      statusTone: "muted",
    };
  }
  if (state === "in_progress") {
    const hasActiveTaskWork = ctx?.hasActiveLeadTurn || (matter.hasActiveTaskWork ?? (
      matter.task.status === "running"
      || matter.subtasksPreview?.some((s) => s.status === "running" || s.status === "queued")
    ));
    const backgroundActivity = hasActiveTaskWork
      ? undefined
      : hasActiveWakeAsyncSubagents(matter) ? "subagent"
        : hasActiveWakeAsyncCommands(matter) ? "command"
          : hasActiveWakeupWatches(matter) ? "wakeup" : undefined;
    const activeLabel = backgroundActivity === "subagent"
      ? tr("子代理执行中", "Sub-agent Running")
      : backgroundActivity === "command"
        ? tr("后台执行中", "In Background")
        : backgroundActivity === "wakeup"
          ? tr("等待唤醒中", "Awaiting Wake")
          : (ACTIVE_MATTER_PHASES.has(matter.matterPhase) ? phaseLabel : tr("推进中", "In Progress"));
    return {
      iconKind,
      iconTone: "busy",
      railTag: { label: activeLabel, tone: "busy" },
      statusLabel: activeLabel,
      statusTone: "busy",
      ...(backgroundActivity ? { backgroundActivity } : {}),
    };
  }
  if (state === "awaiting_approval") {
    const count = ctx?.pendingApprovalCount ?? matter.pendingDecisionCount;
    const decisionLabel = count > 1
      ? tr("待确认 {count} 项", "{count} to confirm", { count })
      : tr("待确认", "To confirm");
    return {
      iconKind,
      iconTone: "warn",
      railTag: { label: decisionLabel, tone: "warn" },
      statusLabel: decisionLabel,
      statusTone: "warn",
    };
  }
  if (matter.matterPhase === "interrupted") {
    const isFailed = matter.task.status === "failed";
    const interruptedLabel = isFailed ? tr("执行失败", "Failed") : tr("已中断", "Interrupted");
    return {
      iconKind,
      iconTone: "warn",
      railTag: { label: interruptedLabel, tone: "warn" },
      statusLabel: interruptedLabel,
      statusTone: "warn",
    };
  }
  if (matter.matterPhase === "needs_boss") {
    const confirmLabel = tr("待确认", "Needs Confirm");
    return {
      iconKind,
      iconTone: "warn",
      railTag: { label: confirmLabel, tone: "warn" },
      statusLabel: confirmLabel,
      statusTone: "warn",
    };
  }
  if (isMatterUnseen(matter)) {
    const newReplyLabel = tr("新回复", "New Reply");
    return {
      iconKind,
      iconTone: "ready",
      railTag: { label: newReplyLabel, tone: "ready" },
      statusLabel: newReplyLabel,
      statusTone: "ready",
    };
  }
  const viewedPendingLabel = tr("已看未处理", "Pending Action");
  return {
    iconKind,
    iconTone: "purple",
    railTag: { label: viewedPendingLabel, tone: "purple" },
    statusLabel: viewedPendingLabel,
    statusTone: "purple",
  };
}
