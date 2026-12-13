import type {
  InboxItem,
  MatterDisposition,
  MatterHandoffHighlight,
  MatterSuggestedAction,
  MatterSummary,
  MatterWaitingMeta,
} from "../../packages/agent/protocol.ts";

export type TasksWorkbenchView =
  | "my_turn"
  | "in_progress"
  | "waiting"
  | "automations"
  | "closed"
  | "all";

export function resolveMatterDisposition(matter: MatterSummary): MatterDisposition {
  if (matter.pendingDecisionCount > 0 && matter.matterPhase !== "cancelled") {
    return "needs_action";
  }
  if (
    matter.matterPhase === "triaged"
    || matter.matterPhase === "planning"
    || matter.matterPhase === "running"
    || matter.matterPhase === "recovering"
    || matter.matterPhase === "finalizing"
  ) {
    return "in_progress";
  }
  if (
    matter.disposition === "waiting"
    || matter.disposition === "closed"
    || matter.disposition === "needs_action"
    || matter.disposition === "in_progress"
  ) {
    return matter.disposition;
  }
  return matter.matterPhase === "cancelled" ? "closed" : "needs_action";
}

export function getMatterDeliveredTimestamp(matter: MatterSummary): number {
  return matter.lastDeliveredAt ?? matter.task.finishedAt ?? matter.task.updatedAt;
}

export function isMatterUnseen(matter: MatterSummary): boolean {
  if (resolveMatterDisposition(matter) !== "needs_action") return false;
  const viewedAt = matter.lastViewedAt ?? 0;
  const deliveredAt = getMatterDeliveredTimestamp(matter);
  return viewedAt < deliveredAt;
}

export function isMatterViewedPending(matter: MatterSummary): boolean {
  if (resolveMatterDisposition(matter) !== "needs_action") return false;
  return !isMatterUnseen(matter);
}

export function partitionMyTurnMatters(matters: readonly MatterSummary[]): {
  unseen: MatterSummary[];
  viewedPending: MatterSummary[];
  allMyTurn: MatterSummary[];
} {
  const unseen: MatterSummary[] = [];
  const viewedPending: MatterSummary[] = [];
  for (const m of matters) {
    if (resolveMatterDisposition(m) !== "needs_action") continue;
    if (isMatterUnseen(m)) unseen.push(m);
    else viewedPending.push(m);
  }
  const sortByUrgencyAndRecency = (a: MatterSummary, b: MatterSummary) => {
    const aUrgent = (a.pendingDecisionCount > 0 || a.matterPhase === "needs_boss" || a.matterPhase === "interrupted") ? 0 : 1;
    const bUrgent = (b.pendingDecisionCount > 0 || b.matterPhase === "needs_boss" || b.matterPhase === "interrupted") ? 0 : 1;
    if (aUrgent !== bUrgent) return aUrgent - bUrgent;
    return getMatterDeliveredTimestamp(b) - getMatterDeliveredTimestamp(a);
  };
  unseen.sort(sortByUrgencyAndRecency);
  viewedPending.sort(sortByUrgencyAndRecency);
  return {
    unseen,
    viewedPending,
    allMyTurn: [...unseen, ...viewedPending],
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
      .filter((m) => resolveMatterDisposition(m) === "needs_action")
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
 * counts ALL `待我处理` matters (both `新动态` and `已看未处理`) plus any standalone non-matter
 * pending approvals/plan reviews so nothing slips through the cracks.
 */
export function computeTasksNavBadgeSummary(
  matters: readonly MatterSummary[],
  inboxItems: readonly InboxItem[],
): {
  total: number;
  unseenCount: number;
  viewedPendingCount: number;
  externalPendingCount: number;
  hasUrgent: boolean;
} {
  const { unseen, viewedPending } = partitionMyTurnMatters(matters);
  const externalPending = selectExternalPendingInboxItems(inboxItems, matters);
  const hasUrgent = externalPending.length > 0
    || unseen.some((m) => m.pendingDecisionCount > 0 || m.matterPhase === "needs_boss" || m.matterPhase === "interrupted")
    || viewedPending.some((m) => m.pendingDecisionCount > 0 || m.matterPhase === "needs_boss");
  return {
    total: unseen.length + viewedPending.length + externalPending.length,
    unseenCount: unseen.length + externalPending.length,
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
 * - `"pending"`: at least one matter awaits user confirmation/action (`needs_action`)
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
    const disp = resolveMatterDisposition(m);
    if (disp !== "needs_action" && disp !== "in_progress") continue;
    const prev = counts.get(pid) ?? { pendingCount: 0, runningCount: 0 };
    if (disp === "needs_action") prev.pendingCount += 1;
    else prev.runningCount += 1;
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
  const fromBrief = matter.handoffBrief?.currentState?.trim();
  if (fromBrief) return fromBrief;
  const fromBoss = matter.bossSummary?.trim();
  if (fromBoss) return fromBoss;
  if (matter.matterPhase === "completed") return "本轮交付已完成，待你确认";
  if (matter.matterPhase === "needs_boss") return "需要你确认决策卡或补充要求";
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

export interface HandoffCardPresentation {
  variant: HandoffCardVariant;
  iconTone: "neutral" | "warn" | "ready" | "accent";
  pillTone: "neutral" | "warn" | "ready" | "accent";
  pillDotState?: "warn" | "ready" | "busy";
  pillLabel: string;
  headline: string;
  subtitle?: string;
  highlights: MatterHandoffHighlight[];
  riskFlags: string[];
  nextActions: MatterSuggestedAction[];
  /** True when the card has no extra structured content/actions beyond a simple heuristic completion and can render as a compact 1-row closing strip. */
  compactBar: boolean;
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

export function resolveHandoffCardPresentation(matter: MatterSummary): HandoffCardPresentation {
  const brief = matter.handoffBrief;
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
    return {
      variant: "interrupted",
      iconTone: "neutral",
      pillTone: "neutral",
      pillDotState: "warn",
      pillLabel: "进展已保留",
      headline: "本次运行已中断",
      subtitle: hasCustomProgress
        ? rawProgress
        : "可接着上次上下文与工作区进展继续执行，无需从头开始。",
      highlights,
      riskFlags,
      nextActions: [resumeAction, ...otherActions],
      compactBar: false,
    };
  }

  if (brief?.readiness === "ready_to_close" || (!brief && matter.matterPhase === "completed")) {
    const compactBar = highlights.length === 0
      && riskFlags.length === 0
      && rawNextActions.length === 0
      && !reason
      && (!brief || brief.source === "heuristic");
    return {
      variant: "ready_to_close",
      iconTone: "ready",
      pillTone: "ready",
      pillLabel: "可直接完成",
      headline: stateLine,
      ...(reason ? { subtitle: reason } : {}),
      highlights,
      riskFlags,
      nextActions: rawNextActions,
      compactBar,
    };
  }

  if (brief?.readiness === "blocked" || matter.matterPhase === "needs_boss") {
    return {
      variant: "blocked",
      iconTone: "warn",
      pillTone: "warn",
      pillLabel: "待你确认",
      headline: stateLine,
      ...(reason ? { subtitle: reason } : {}),
      highlights,
      riskFlags,
      nextActions: rawNextActions,
      compactBar: false,
    };
  }

  return {
    variant: "needs_next_step",
    iconTone: "accent",
    pillTone: "accent",
    pillLabel: "建议继续",
    headline: stateLine,
    ...(reason ? { subtitle: reason } : {}),
    highlights,
    riskFlags,
    nextActions: rawNextActions,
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
export function resolveMatterStatusIconKind(matter: MatterSummary): MatterStatusIconKind {
  const disp = resolveMatterDisposition(matter);
  if (disp === "closed") {
    return matter.matterPhase === "cancelled" ? "cancelled" : "closed";
  }
  if (disp === "waiting") {
    return "waiting";
  }
  if (disp === "in_progress") {
    return "in_progress";
  }
  if (matter.pendingDecisionCount > 0 || matter.matterPhase === "needs_boss") {
    return "decision";
  }
  if (matter.matterPhase === "interrupted") {
    return "interrupted";
  }
  return isMatterUnseen(matter) ? "unseen_reply" : "seen_pending";
}
