import type {
  InboxItem,
  MatterDisposition,
  MatterHandoffHighlight,
  MatterInteractionState,
  MatterSuggestedAction,
  MatterSummary,
  MatterWaitingMeta,
  MatterWorkingLedger,
} from "../../packages/agent/protocol.ts";
import {
  buildContinueItemPrompt,
  buildVerifyDeliverablesPrompt,
  summarizeLedgerPresentation,
} from "./matter-ledger-presentation.ts";

export type TasksWorkbenchView =
  | "my_turn"
  | "in_progress"
  | "waiting"
  | "automations"
  | "closed"
  | "all";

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
  if (ctx?.hasActiveLeadTurn || ACTIVE_MATTER_PHASES.has(matter.matterPhase)) {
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

/**
 * Partitions and sorts matters for the Tasks left rail by user-attention priority:
 * 1. `awaiting_approval` (mid-run permission/input/decision pauses, always pinned first)
 * 2. `needs_review` (unseen urgent -> unseen normal -> seen urgent -> seen normal)
 * 3. `waiting` (soonest scheduled wakeAt first, unset last)
 * 4. `in_progress` (autonomous background work needing no immediate user attention sits at the bottom of open tasks, newest updatedAt first)
 * 5. `closed` (separate collapsible Completed drawer, newest closedAt/updatedAt first)
 */
export function partitionTaskRailMatters(matters: readonly MatterSummary[]): {
  myTurn: ReturnType<typeof partitionMyTurnMatters>;
  waiting: MatterSummary[];
  inProgress: MatterSummary[];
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
    openOrdered: [...myTurn.allMyTurn, ...waiting, ...inProgress],
    closed,
  };
}

/**
 * Pending inbox items (approvals or plan reviews) that originate outside a top-level Matter
 * (e.g. Feishu/WeChat outbound approval or partner direct chat approval/plan).
 */
export function selectExternalPendingInboxItems(
  inboxItems: readonly InboxItem[],
  matters: readonly MatterSummary[],
): InboxItem[] {
  const myTurnMatterIds = new Set(
    matters
      .filter((m) => {
        const s = resolveMatterInteractionState(m);
        return s === "awaiting_approval" || s === "needs_review";
      })
      .map((m) => m.task.id),
  );
  return inboxItems.filter((item) => {
    if (item.status !== "pending") return false;
    if (item.kind === "matter_completed") return false;
    if (item.rootTaskId && myTurnMatterIds.has(item.rootTaskId)) return false;
    return true;
  });
}

/**
 * Total badge count on the primary "任务" navigation item:
 * counts ALL matters awaiting approval or review (both unseen and viewed-pending)
 * plus any standalone non-matter pending approvals/plan reviews.
 */
export function computeTasksNavBadgeSummary(
  matters: readonly MatterSummary[],
  inboxItems: readonly InboxItem[],
): {
  total: number;
  awaitingApprovalCount: number;
  unseenCount: number;
  viewedPendingCount: number;
  externalPendingCount: number;
  hasUrgent: boolean;
} {
  const { awaitingApproval, unseen, viewedPending } = partitionMyTurnMatters(matters);
  const externalPending = selectExternalPendingInboxItems(inboxItems, matters);
  const hasUrgent = externalPending.length > 0
    || awaitingApproval.length > 0
    || unseen.some((m) => m.matterPhase === "needs_boss" || m.matterPhase === "interrupted")
    || viewedPending.some((m) => m.matterPhase === "needs_boss");
  return {
    total: awaitingApproval.length + unseen.length + viewedPending.length + externalPending.length,
    awaitingApprovalCount: awaitingApproval.length,
    unseenCount: awaitingApproval.length + unseen.length + externalPending.length,
    viewedPendingCount: viewedPending.length,
    externalPendingCount: externalPending.length,
    hasUrgent,
  };
}

export type ProjectNavActivityState = "idle" | "running" | "pending";

export interface ProjectNavActivitySummary {
  state: ProjectNavActivityState;
  pendingCount: number;
  runningCount: number;
}

/**
 * Summarizes live task activity per project for the sidebar indicator dot:
 * - `"pending"`: at least one matter awaits approval or review (`awaiting_approval` / `needs_review`)
 * - `"running"`: at least one matter is actively executing (`in_progress`) and none are pending
 * - `"idle"` (absent): no running or confirmation-waiting matters (only waiting/closed/empty)
 */
export function computeProjectNavActivityMap(
  matters: readonly MatterSummary[],
): Map<string, ProjectNavActivitySummary> {
  const counts = new Map<string, { pendingCount: number; runningCount: number }>();
  for (const m of matters) {
    const pid = m.task.projectId;
    if (!pid) continue;
    const state = resolveMatterInteractionState(m);
    if (state !== "awaiting_approval" && state !== "needs_review" && state !== "in_progress") continue;
    const prev = counts.get(pid) ?? { pendingCount: 0, runningCount: 0 };
    if (state === "in_progress") prev.runningCount += 1;
    else prev.pendingCount += 1;
    counts.set(pid, prev);
  }
  const result = new Map<string, ProjectNavActivitySummary>();
  for (const [pid, { pendingCount, runningCount }] of counts) {
    const state: ProjectNavActivityState = pendingCount > 0
      ? "pending"
      : runningCount > 0
        ? "running"
        : "idle";
    result.set(pid, { state, pendingCount, runningCount });
  }
  return result;
}

export function formatProjectNavStatusSummary(
  summary?: ProjectNavActivitySummary,
): string {
  if (!summary) return "";
  const parts: string[] = [];
  if (summary.pendingCount > 0) parts.push(`${summary.pendingCount} 项待确认`);
  if (summary.runningCount > 0) parts.push(`${summary.runningCount} 项运行中`);
  return parts.join(" · ");
}

export function getMatterCurrentStateLine(matter: MatterSummary): string {
  if (resolveMatterInteractionState(matter) === "awaiting_approval") {
    return "执行暂停，等待你的授权或确认后继续";
  }
  const fromBrief = matter.handoffBrief?.currentState?.trim();
  if (fromBrief) return fromBrief;
  const fromBoss = matter.bossSummary?.trim();
  if (fromBoss) return fromBoss;
  if (matter.matterPhase === "completed") return "本轮交付已完成，待你确认";
  if (matter.matterPhase === "needs_boss") return "任务遇到阻塞，待你确认处理方式";
  if (matter.matterPhase === "interrupted") return "任务已中断，已有进展已保留";
  return "负责人正在推进执行";
}

export const RESUME_INTERRUPTED_ACTION_ID = "resume-interrupted";

const GENERIC_INTERRUPTED_COPY_RE = /^(?:应用关闭或重启|上次运行因进程退出|本次运行因应用退出|任务已中断|跟进运行已中断|内部排查运行已中断|运行已中断)/;

export type HandoffCardVariant =
  | "interrupted"
  | "ready_to_close"
  | "needs_next_step"
  | "blocked";

export interface HandoffLedgerSuggestedAction {
  id: string;
  label: string;
  prompt: string;
  focusItemId?: string;
  tone: "primary" | "default";
}

export interface HandoffCardPresentation {
  variant: HandoffCardVariant;
  iconTone: "neutral" | "warn" | "ready" | "accent";
  pillTone: "neutral" | "warn" | "ready" | "accent";
  pillDotState?: "warn" | "ready" | "busy";
  pillLabel: string;
  headline: string;
  subtitle?: string;
  /** Concise single-line closure gate message shown in the slim in-thread bar (never duplicates reply prose). */
  gateHeadline: string;
  /** Live task progress summary chip (e.g. "进度 2/5" or "产出 14") when ledger has content. */
  ledgerChipLabel?: string;
  /** Non-empty when closing now would leave unfinished ledger items, open deliverables, or pending blockers. */
  openLoopWarning?: string;
  /** True when clicking "标记完成" should require a lightweight inline confirmation first. */
  confirmBeforeClose: boolean;
  highlights: MatterHandoffHighlight[];
  riskFlags: string[];
  nextActions: MatterSuggestedAction[];
  /** Action buttons synthesized directly from the live Working Ledger when the agent did not provide followup actions. */
  ledgerSuggestedActions: HandoffLedgerSuggestedAction[];
  /** True when the card has no extra structured content/actions beyond a simple heuristic completion and can render as a compact 1-row closing strip. */
  compactBar: boolean;
}

function clipShortLabel(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

function buildLedgerSuggestedActions(
  ledger: MatterWorkingLedger | null | undefined,
  existingActions: readonly MatterSuggestedAction[],
): HandoffLedgerSuggestedAction[] {
  if (!ledger) return [];
  const stats = summarizeLedgerPresentation(ledger);
  if (!stats.hasContent) return [];

  const hasFollowupOrReview = existingActions.some(
    (a) => a.kind === "followup" || a.kind === "review",
  );
  if (hasFollowupOrReview) return [];

  const actions: HandoffLedgerSuggestedAction[] = [];
  const delById = new Map(ledger.deliverables.map((d) => [d.id, d]));

  const pickNextItem = () => {
    const focus = stats.activeFocusItem;
    if (focus && focus.status !== "done" && focus.status !== "deferred") {
      return focus;
    }
    const order = ["blocked", "in_progress", "partial", "todo"] as const;
    for (const status of order) {
      const found = ledger.items.find((it) => it.status === status);
      if (found) return found;
    }
    return undefined;
  };

  const nextItem = pickNextItem();
  if (nextItem) {
    actions.push({
      id: `ledger-continue:${nextItem.id}`,
      label: `继续「${clipShortLabel(nextItem.title, 14)}」`,
      prompt: buildContinueItemPrompt(nextItem, delById),
      focusItemId: nextItem.id,
      tone: existingActions.length === 0 ? "primary" : "default",
    });
  }

  if (stats.openDeliverableCount > 0 && actions.length < 2) {
    actions.push({
      id: "ledger-verify-deliverables",
      label: `核对 ${stats.openDeliverableCount} 个产出状态`,
      prompt: buildVerifyDeliverablesPrompt(ledger.deliverables),
      tone: actions.length === 0 && existingActions.length === 0 ? "primary" : "default",
    });
  }

  return actions;
}

function buildFallbackResumeAction(): MatterSuggestedAction {
  return {
    id: RESUME_INTERRUPTED_ACTION_ID,
    label: "继续运行",
    description: "承接中断前的上下文与工作区进展继续完成剩余步骤",
    kind: "followup",
    prompt: "请承接上次中断前的上下文与工作区现状，直接继续完成剩余未完成步骤并输出完整交付。",
    tone: "primary",
  };
}

/**
 * Resolves the post-turn review/handoff closing card for a `needs_review` Matter.
 * Callers must only invoke this when `resolveMatterInteractionState(...) === "needs_review"` —
 * mid-run `awaiting_approval` matters use `ComposerApprovalDock` exclusively and never show a closing card.
 */
export function resolveHandoffCardPresentation(
  matter: MatterSummary,
  workingLedgerOverride?: MatterWorkingLedger | null,
): HandoffCardPresentation {
  const brief = matter.handoffBrief;
  const ledger = workingLedgerOverride !== undefined ? workingLedgerOverride : matter.workingLedger;
  const ledgerStats = summarizeLedgerPresentation(ledger);
  const ledgerChipLabel = ledgerStats.headerChipLabel || undefined;
  const rawNextActions = (brief?.nextActions ?? []).filter((a) => (
    a.kind === "followup"
    || a.kind === "review"
    || (a.kind === "open_link" && Boolean(a.href?.trim()))
  ));
  const stateLine = getMatterCurrentStateLine(matter);
  const rawReason = brief?.readinessReason?.trim();
  const reason = rawReason && rawReason !== stateLine ? rawReason : undefined;
  const highlights = brief?.highlights ?? [];
  const riskFlags = brief?.riskFlags ?? [];

  if (matter.matterPhase === "interrupted") {
    const existingResume = rawNextActions.find((a) => a.id === RESUME_INTERRUPTED_ACTION_ID);
    const otherActions = rawNextActions.filter((a) => a.id !== RESUME_INTERRUPTED_ACTION_ID);
    const resumeAction: MatterSuggestedAction = existingResume
      ? { ...existingResume, label: existingResume.label || "继续运行", tone: "primary" }
      : buildFallbackResumeAction();
    const rawProgress = brief?.currentState?.trim() || matter.bossSummary?.trim() || "";
    const hasCustomProgress = Boolean(rawProgress) && !GENERIC_INTERRUPTED_COPY_RE.test(rawProgress);
    const subtitle = hasCustomProgress
      ? rawProgress
      : "可接着上次上下文与工作区进展继续执行，无需从头开始。";
    return {
      variant: "interrupted",
      iconTone: "neutral",
      pillTone: "neutral",
      pillDotState: "warn",
      pillLabel: "进展已保留",
      headline: "本次运行已中断",
      subtitle,
      gateHeadline: "本次运行已中断",
      ...(ledgerChipLabel ? { ledgerChipLabel } : {}),
      ...(ledgerStats.openLoopWarning ? { openLoopWarning: ledgerStats.openLoopWarning } : {}),
      confirmBeforeClose: true,
      highlights,
      riskFlags,
      nextActions: [resumeAction, ...otherActions],
      ledgerSuggestedActions: [],
      compactBar: false,
    };
  }

  const pendingHighlight = highlights.find((h) => h.status === "pending" || h.status === "warn");
  const pendingHighlightNote = pendingHighlight
    ? `${pendingHighlight.label}：${pendingHighlight.value}`
    : undefined;
  const ledgerOpenLoop = ledgerStats.openLoopWarning ?? undefined;
  const hasLedgerBlocked = ledgerStats.blockedCount > 0;
  const hasAnyOpenLoop = Boolean(ledgerOpenLoop || pendingHighlightNote || riskFlags.length > 0);

  // Determine effective readiness with live ledger + pending-blocker guardrails
  let effectiveVariant: Exclude<HandoffCardVariant, "interrupted">;
  if (brief?.readiness === "blocked" || matter.matterPhase === "needs_boss" || hasLedgerBlocked) {
    effectiveVariant = "blocked";
  } else if (
    (brief?.readiness === "ready_to_close" || (!brief && matter.matterPhase === "completed"))
    && !hasAnyOpenLoop
  ) {
    effectiveVariant = "ready_to_close";
  } else {
    effectiveVariant = "needs_next_step";
  }

  if (effectiveVariant === "ready_to_close") {
    const compactBar = highlights.length === 0
      && riskFlags.length === 0
      && rawNextActions.length === 0
      && !reason
      && (!brief || brief.source === "heuristic");
    const gateHeadline = ledgerStats.hasContent && ledgerStats.totalItems > 0
      ? `已全部闭环（${ledgerStats.doneCount}/${ledgerStats.totalItems} 项完成）`
      : "本轮已完成，可直接结案或继续补充";
    return {
      variant: "ready_to_close",
      iconTone: "ready",
      pillTone: "ready",
      pillLabel: "可直接完成",
      headline: stateLine,
      ...(reason ? { subtitle: reason } : {}),
      gateHeadline,
      ...(ledgerChipLabel ? { ledgerChipLabel } : {}),
      confirmBeforeClose: false,
      highlights,
      riskFlags,
      nextActions: rawNextActions,
      ledgerSuggestedActions: [],
      compactBar,
    };
  }

  const ledgerSuggestedActions = buildLedgerSuggestedActions(ledger, rawNextActions);
  const openLoopWarning = ledgerOpenLoop || reason || pendingHighlightNote || riskFlags[0] || undefined;

  if (effectiveVariant === "blocked") {
    const gateHeadline = openLoopWarning || "存在阻塞或待确认项，需先处理";
    return {
      variant: "blocked",
      iconTone: "warn",
      pillTone: "warn",
      pillLabel: "待你确认",
      headline: stateLine,
      ...(reason ? { subtitle: reason } : (openLoopWarning && openLoopWarning !== stateLine ? { subtitle: openLoopWarning } : {})),
      gateHeadline,
      ...(ledgerChipLabel ? { ledgerChipLabel } : {}),
      ...(openLoopWarning ? { openLoopWarning } : {}),
      confirmBeforeClose: true,
      highlights,
      riskFlags,
      nextActions: rawNextActions,
      ledgerSuggestedActions,
      compactBar: false,
    };
  }

  const gateHeadline = openLoopWarning || "本轮尚未闭环，建议继续推进";
  return {
    variant: "needs_next_step",
    iconTone: ledgerOpenLoop ? "warn" : "accent",
    pillTone: ledgerOpenLoop ? "warn" : "accent",
    pillLabel: ledgerOpenLoop ? "未闭环" : "建议继续",
    headline: stateLine,
    ...(reason ? { subtitle: reason } : (openLoopWarning && openLoopWarning !== stateLine ? { subtitle: openLoopWarning } : {})),
    gateHeadline,
    ...(ledgerChipLabel ? { ledgerChipLabel } : {}),
    ...(openLoopWarning ? { openLoopWarning } : {}),
    confirmBeforeClose: Boolean(openLoopWarning || ledgerStats.unfinishedCount > 0 || ledgerStats.openDeliverableCount > 0),
    highlights,
    riskFlags,
    nextActions: rawNextActions,
    ledgerSuggestedActions,
    compactBar: false,
  };
}

export function formatWakeClockLabel(wakeAt: number, now = Date.now()): string {
  const target = new Date(wakeAt);
  const current = new Date(now);
  const hh = String(target.getHours()).padStart(2, "0");
  const mm = String(target.getMinutes()).padStart(2, "0");
  const sameDay = target.getFullYear() === current.getFullYear()
    && target.getMonth() === current.getMonth()
    && target.getDate() === current.getDate();
  if (sameDay) return `今天 ${hh}:${mm}`;
  const tomorrow = new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1);
  const isTomorrow = target.getFullYear() === tomorrow.getFullYear()
    && target.getMonth() === tomorrow.getMonth()
    && target.getDate() === tomorrow.getDate();
  if (isTomorrow) return `明天 ${hh}:${mm}`;
  return `${target.getMonth() + 1}/${target.getDate()} ${hh}:${mm}`;
}

export function formatWaitingSummary(
  meta: MatterWaitingMeta | undefined,
  mattersById: Map<string, MatterSummary>,
  now = Date.now(),
): string {
  if (!meta) return "已搁置，等待后续继续";
  const parts: string[] = [];
  if (meta.waitForMatterIds && meta.waitForMatterIds.length > 0) {
    const names = meta.waitForMatterIds.map((id) => {
      const m = mattersById.get(id);
      return m ? `「${m.task.title}」` : "前置任务";
    });
    const suffix = meta.onWakeAction === "auto_resume" ? "完成后自动续跑" : "完成后提醒";
    parts.push(`等 ${names.join("、")} ${suffix}`);
  }
  if (meta.wakeAt) {
    const suffix = meta.onWakeAction === "auto_resume" ? "自动续跑" : "提醒";
    parts.push(`${formatWakeClockLabel(meta.wakeAt, now)} ${suffix}`);
  }
  if (meta.reason?.trim()) {
    parts.push(meta.reason.trim());
  }
  return parts.join(" · ") || "已搁置，等待后续继续";
}

export type MatterStatusIconKind =
  | "closed"
  | "cancelled"
  | "decision"
  | "interrupted"
  | "unseen_reply"
  | "seen_pending"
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
  const state = resolveMatterInteractionState(matter, ctx);
  if (state === "closed") {
    return matter.matterPhase === "cancelled" ? "cancelled" : "closed";
  }
  if (state === "waiting") {
    return "waiting";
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
}

/**
 * Resolves the canonical sidebar status presentation (icon, tone, tag, label) shared across
 * the Tasks left rail, Partner right Tasks sidebar, and Task header badge from `MatterInteractionState`:
 * - `awaiting_approval` -> bright amber ("warn", 「待拍板」) — mid-run permission/input/decision pause
 * - `needs_review`:
 *   - interrupted -> bright amber ("warn", 「已中断」)
 *   - blocked (`needs_boss` with no live approval) -> bright amber ("warn", 「待确认」)
 *   - unseen -> bright green ("ready", 「新回复」)
 *   - seen -> bright purple ("purple", 「已看未处理」)
 * - `waiting` -> faint neutral gray ("muted", 「等待中」)
 * - `in_progress` -> fixed bright blue ("busy", 「推进中」/ phaseLabel)
 * - `closed` -> calm neutral gray checkmark ("done", 「已完成」) or dash ("muted", 「已终止」)
 */
export function resolveMatterSidebarStatus(
  matter: MatterSummary,
  phaseLabel: string,
  ctx?: MatterInteractionContext,
): MatterSidebarStatusPresentation {
  const state = resolveMatterInteractionState(matter, ctx);
  const iconKind = resolveMatterStatusIconKind(matter, ctx);

  if (state === "closed") {
    if (matter.matterPhase === "cancelled") {
      return {
        iconKind,
        iconTone: "muted",
        railTag: null,
        statusLabel: "已终止",
        statusTone: "muted",
      };
    }
    return {
      iconKind,
      iconTone: "done",
      railTag: null,
      statusLabel: "已完成",
      statusTone: "done",
    };
  }
  if (state === "waiting") {
    return {
      iconKind,
      iconTone: "muted",
      railTag: { label: "等待中", tone: "muted" },
      statusLabel: "等待中",
      statusTone: "muted",
    };
  }
  if (state === "in_progress") {
    const activeLabel = ACTIVE_MATTER_PHASES.has(matter.matterPhase) ? phaseLabel : "推进中";
    return {
      iconKind,
      iconTone: "busy",
      railTag: { label: activeLabel, tone: "busy" },
      statusLabel: activeLabel,
      statusTone: "busy",
    };
  }
  if (state === "awaiting_approval") {
    return {
      iconKind,
      iconTone: "warn",
      railTag: { label: "待拍板", tone: "warn" },
      statusLabel: "待拍板",
      statusTone: "warn",
    };
  }
  if (matter.matterPhase === "interrupted") {
    return {
      iconKind,
      iconTone: "warn",
      railTag: { label: "已中断", tone: "warn" },
      statusLabel: "已中断",
      statusTone: "warn",
    };
  }
  if (matter.matterPhase === "needs_boss") {
    return {
      iconKind,
      iconTone: "warn",
      railTag: { label: "待确认", tone: "warn" },
      statusLabel: "待确认",
      statusTone: "warn",
    };
  }
  if (isMatterUnseen(matter)) {
    return {
      iconKind,
      iconTone: "ready",
      railTag: { label: "新回复", tone: "ready" },
      statusLabel: "新回复",
      statusTone: "ready",
    };
  }
  return {
    iconKind,
    iconTone: "purple",
    railTag: { label: "已看未处理", tone: "purple" },
    statusLabel: "已看未处理",
    statusTone: "purple",
  };
}
