import type {
  InboxItem,
  MatterDisposition,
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
