import type { ApprovalRequest, MatterSummary, MatterXray } from "../../packages/agent/protocol.ts";
import { formatApprovalDisplayTitle } from "./approval-presentation.ts";
import { tr } from "./i18n.ts";
import { getMatterDeliveredTimestamp, isMatterUnseen, resolveMatterInteractionState } from "./matter-disposition.ts";

/** Navigation only. Resolving approvals and opening/downloading a file are separate actions. */
export type MatterAttentionTarget = { kind: "approval" | "document" | "artifact"; id: string };

export interface MatterAttention {
  text: string;
  target?: MatterAttentionTarget;
}

/** A link may survive deletion or a refresh. Do not acknowledge a different delivery while resolving it. */
export function deliveryJumpState(
  target: MatterAttentionTarget | undefined, detail: MatterXray | null | undefined, listed?: MatterSummary | null,
) {
  if (!target || target.kind === "approval") return "none";
  if (!detail || (listed && listed.task.id !== detail.matter.task.id)) return "loading";
  if ((listed?.lastDeliveredAt ?? 0) > getMatterDeliveredTimestamp(detail.matter)) return "outdated";
  if (target.kind === "artifact") return detail.artifacts?.some(item => item.id === target.id) ? "ready" : "missing";
  const doc = detail.documents?.find(item => item.id === target.id);
  if (!doc) return "missing";
  const latest = listed?.latestDeliverable;
  return latest?.kind === "document" && latest.id === doc.id && doc.currentRevision < latest.revision
    ? "outdated" : "ready";
}

export function missingTargetLabel(kind: MatterAttentionTarget["kind"] | "outdated") {
  switch (kind) {
    case "outdated": return tr("最新内容尚未同步。", "The latest content has not synced yet.");
    case "approval": return tr("这项确认已不在待处理列表中。", "This decision is no longer pending.");
    case "document": return tr("暂时找不到这份文档。", "This document is unavailable.");
    case "artifact": return tr("暂时找不到这个文件。", "This file is unavailable.");
  }
}

/** A viewed receipt can reach the list before a cached detail is refreshed. */
export function withLatestViewReceipt(detail?: MatterSummary, listed?: MatterSummary | null) {
  if (!detail || !listed) return detail ?? listed;
  if (detail.task.id !== listed.task.id || (listed.lastViewedAt ?? 0) <= (detail.lastViewedAt ?? 0)) return detail;
  return { ...detail, lastViewedAt: listed.lastViewedAt };
}

/** A list preview or cached detail predating the listed result cannot acknowledge it. */
export function loadedDeliveryKey(
  detail: MatterSummary | null | undefined,
  listed?: MatterSummary | null,
): string | undefined {
  if (!detail || !isMatterUnseen(detail)) return;
  const at = getMatterDeliveredTimestamp(detail);
  if (listed && (listed.task.id !== detail.task.id || (listed.lastDeliveredAt ?? 0) > at
    || (listed.lastViewedAt ?? 0) >= at || listed.pendingDecisionCount > 0)) return;
  return `${detail.task.id}:${at}`;
}

export function pendingByMatter(approvals: readonly ApprovalRequest[]) {
  const result = new Map<string, ApprovalRequest>();
  for (const approval of approvals) {
    const id = approval.rootTaskId || approval.taskId;
    if (!id || approval.status !== "pending") continue;
    const first = result.get(id);
    if (!first || first.createdAt > approval.createdAt) result.set(id, approval);
  }
  return result;
}

/** Keep the row, its filter, and the navigation count in sync if approvals arrive before task summaries. */
export function withPendingApprovals<T extends MatterSummary>(matters: readonly T[], approvals: readonly ApprovalRequest[]): T[] {
  const ids = new Map<string, Set<string>>();
  for (const approval of approvals) {
    const taskId = approval.rootTaskId || approval.taskId;
    if (!taskId || approval.status !== "pending") continue;
    const group = ids.get(taskId) ?? new Set<string>();
    group.add(approval.id);
    ids.set(taskId, group);
  }
  return matters.map(matter => {
    const count = ids.get(matter.task.id)?.size ?? 0;
    return count > (matter.pendingDecisionCount ?? 0) ? { ...matter, pendingDecisionCount: count } : matter;
  });
}

export function matterAttention(matter: MatterSummary, approval?: ApprovalRequest): MatterAttention | undefined {
  const pending = approval?.status === "pending" && (approval.rootTaskId || approval.taskId) === matter.task.id
    ? approval : undefined;
  const state = resolveMatterInteractionState(matter, pending ? { pendingApprovalCount: 1 } : undefined);
  if (state === "awaiting_approval") {
    if (!pending) return { text: tr("查看待确认事项", "View pending decisions") };
    return {
      text: formatApprovalDisplayTitle(pending, { contextTitle: matter.task.title })
        || tr("查看待确认事项", "View pending decisions"),
      target: { kind: "approval", id: pending.id },
    };
  }
  if (state !== "needs_review") return;
  const file = matter.latestDeliverable;
  if (matter.matterPhase === "completed" && file) {
    return {
      text: file.kind === "document" ? `${file.title} · v${file.revision}` : file.name,
      target: { kind: file.kind, id: file.id },
    };
  }
  const summary = matter.bossSummary?.trim();
  if (summary && summary !== matter.task.title.trim()) return { text: summary };
  return undefined;
}
