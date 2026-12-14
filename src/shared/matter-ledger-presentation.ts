import type {
  MatterLedgerDecisionKind,
  MatterLedgerDeliverable,
  MatterLedgerDeliverableStatus,
  MatterLedgerItem,
  MatterLedgerItemStatus,
  MatterLedgerTurnDelta,
  MatterWorkingLedger,
} from "../../packages/agent/protocol.ts";

export type LedgerTone = "ready" | "accent" | "warn" | "muted" | "error";

export const LEDGER_ITEM_STATUS_META: Record<
  MatterLedgerItemStatus,
  { label: string; shortLabel: string; tone: LedgerTone }
> = {
  done: { label: "已完成", shortLabel: "完成", tone: "ready" },
  partial: { label: "部分完成", shortLabel: "部分", tone: "warn" },
  in_progress: { label: "进行中", shortLabel: "进行中", tone: "accent" },
  todo: { label: "待开始", shortLabel: "待开始", tone: "muted" },
  deferred: { label: "已暂缓", shortLabel: "暂缓", tone: "muted" },
  blocked: { label: "已阻塞", shortLabel: "阻塞", tone: "error" },
};

export const LEDGER_ITEM_STATUS_ORDER: readonly MatterLedgerItemStatus[] = [
  "in_progress",
  "partial",
  "done",
  "todo",
  "deferred",
  "blocked",
];

export const LEDGER_DELIVERABLE_STATUS_META: Record<
  MatterLedgerDeliverableStatus,
  { label: string; tone: LedgerTone }
> = {
  draft: { label: "草稿", tone: "warn" },
  open: { label: "未合入", tone: "accent" },
  merged: { label: "已合入", tone: "ready" },
  closed: { label: "已关闭", tone: "muted" },
  ready: { label: "已生成", tone: "ready" },
  unknown: { label: "待核对", tone: "muted" },
};

export const LEDGER_DELIVERABLE_STATUS_ORDER: readonly MatterLedgerDeliverableStatus[] = [
  "draft",
  "open",
  "merged",
  "ready",
  "closed",
  "unknown",
];

export const LEDGER_DECISION_KIND_META: Record<
  MatterLedgerDecisionKind,
  { label: string; tone: LedgerTone }
> = {
  decided: { label: "拍板", tone: "accent" },
  deferred: { label: "暂缓", tone: "warn" },
  constraint: { label: "约定", tone: "muted" },
};

export interface MatterLedgerPresentation {
  hasContent: boolean;
  totalItems: number;
  doneCount: number;
  partialCount: number;
  inProgressCount: number;
  todoCount: number;
  deferredCount: number;
  blockedCount: number;
  unfinishedCount: number;
  totalDeliverables: number;
  openDeliverableCount: number;
  draftDeliverableCount: number;
  decisionCount: number;
  activeFocusItem?: MatterLedgerItem;
  progressPct: number;
  headerChipLabel: string;
  compactGlobalLabel: string;
  openLoopWarning: string | null;
  deltaByTaskId: Map<string, MatterLedgerTurnDelta>;
}

export function summarizeLedgerPresentation(ledger?: MatterWorkingLedger | null): MatterLedgerPresentation {
  const deltaByTaskId = new Map<string, MatterLedgerTurnDelta>();
  if (!ledger) {
    return {
      hasContent: false,
      totalItems: 0,
      doneCount: 0,
      partialCount: 0,
      inProgressCount: 0,
      todoCount: 0,
      deferredCount: 0,
      blockedCount: 0,
      unfinishedCount: 0,
      totalDeliverables: 0,
      openDeliverableCount: 0,
      draftDeliverableCount: 0,
      decisionCount: 0,
      progressPct: 0,
      headerChipLabel: "",
      compactGlobalLabel: "",
      openLoopWarning: null,
      deltaByTaskId,
    };
  }

  let doneCount = 0;
  let partialCount = 0;
  let inProgressCount = 0;
  let todoCount = 0;
  let deferredCount = 0;
  let blockedCount = 0;
  for (const item of ledger.items) {
    if (item.status === "done") doneCount += 1;
    else if (item.status === "partial") partialCount += 1;
    else if (item.status === "in_progress") inProgressCount += 1;
    else if (item.status === "todo") todoCount += 1;
    else if (item.status === "deferred") deferredCount += 1;
    else if (item.status === "blocked") blockedCount += 1;
  }

  let openDeliverableCount = 0;
  let draftDeliverableCount = 0;
  for (const del of ledger.deliverables) {
    if (del.status === "draft") {
      draftDeliverableCount += 1;
      openDeliverableCount += 1;
    } else if (del.status === "open") {
      openDeliverableCount += 1;
    }
  }

  for (const delta of ledger.turnDeltas ?? []) {
    deltaByTaskId.set(delta.taskId, delta);
  }

  const totalItems = ledger.items.length;
  const totalDeliverables = ledger.deliverables.length;
  const decisionCount = ledger.decisions.length;
  const unfinishedCount = partialCount + inProgressCount + todoCount + blockedCount;
  const hasContent = totalItems > 0 || totalDeliverables > 0 || decisionCount > 0;
  const activeFocusItem = ledger.activeFocusItemId
    ? ledger.items.find((it) => it.id === ledger.activeFocusItemId)
    : undefined;

  const effectiveDenominator = Math.max(0, totalItems - deferredCount);
  const progressPct = effectiveDenominator > 0
    ? Math.round(((doneCount + partialCount * 0.5) / effectiveDenominator) * 100)
    : (totalItems > 0 && doneCount > 0 ? 100 : 0);

  const headerChipLabel = totalItems > 0
    ? `进度 ${doneCount}/${totalItems}`
    : totalDeliverables > 0
      ? `产出 ${totalDeliverables}`
      : decisionCount > 0
        ? `决策 ${decisionCount}`
        : "";

  const globalParts: string[] = [];
  if (totalItems > 0) globalParts.push(`共 ${totalItems} 项（${doneCount} 完成）`);
  if (openDeliverableCount > 0) globalParts.push(`${openDeliverableCount} 个未合入产出`);
  else if (totalDeliverables > 0) globalParts.push(`${totalDeliverables} 个产出`);
  const compactGlobalLabel = globalParts.join(" · ");

  const openLoopParts: string[] = [];
  if (openDeliverableCount > 0) openLoopParts.push(`${openDeliverableCount} 个外部产出尚未合入`);
  if (blockedCount > 0) openLoopParts.push(`${blockedCount} 项阻塞`);
  if (partialCount + inProgressCount > 0) openLoopParts.push(`${partialCount + inProgressCount} 项待补全`);
  const openLoopWarning = openLoopParts.length > 0 ? `未闭环：${openLoopParts.join(" · ")}` : null;

  return {
    hasContent,
    totalItems,
    doneCount,
    partialCount,
    inProgressCount,
    todoCount,
    deferredCount,
    blockedCount,
    unfinishedCount,
    totalDeliverables,
    openDeliverableCount,
    draftDeliverableCount,
    decisionCount,
    ...(activeFocusItem ? { activeFocusItem } : {}),
    progressPct,
    headerChipLabel,
    compactGlobalLabel,
    openLoopWarning,
    deltaByTaskId,
  };
}

export function buildContinueItemPrompt(
  item: MatterLedgerItem,
  deliverablesById?: ReadonlyMap<string, MatterLedgerDeliverable>,
): string {
  const linked = (item.deliverableIds ?? [])
    .map((id) => deliverablesById?.get(id)?.label)
    .filter((label): label is string => Boolean(label));
  const delSuffix = linked.length > 0 ? `（关联产出：${linked.join("、")}）` : "";
  if (item.status === "deferred") {
    return `现在解除暂缓，开始处理工作项「${item.title}」${delSuffix}：`;
  }
  return `围绕工作项「${item.title}」${delSuffix}继续推进：`;
}

export function buildVerifyDeliverablesPrompt(deliverables: readonly MatterLedgerDeliverable[]): string {
  const targets = deliverables
    .filter((d) => d.kind === "mr" || d.kind === "pr" || d.kind === "branch" || d.status === "open" || d.status === "draft" || d.status === "unknown")
    .slice(0, 10);
  const list = (targets.length > 0 ? targets : deliverables.slice(0, 10))
    .map((d) => d.label)
    .join("、");
  return `请核对以下外部产出的最新远端状态（草稿 / 待合入 / 已合入 / 已关闭），并调用 matter_ledger_update 同步更新任务进度：${list}。`;
}

export function buildSyncLedgerPrompt(): string {
  return "请基于本任务目前的全部对话与改动，梳理出完整的事项清单（区分已完成 / 部分完成 / 进行中 / 暂缓 / 阻塞）、所有关联的外部产出（MR/PR/分支/文档及其状态）以及已拍板或暂缓的决策，调用 matter_ledger_update 写入任务进度，并用一句简短确认回复即可。";
}

export type MatterOverviewTabId = "items" | "deliverables" | "subtasks" | "info";

/**
 * Pick the most helpful default secondary tab inside the Matter Overview sidebar
 * so the user lands immediately on actionable content instead of an empty tab.
 */
export function resolveDefaultOverviewTab(params: {
  itemCount: number;
  unfinishedItemCount: number;
  deliverableCount: number;
  openDeliverableCount: number;
  subtaskCount: number;
  decisionCount: number;
}): MatterOverviewTabId {
  if (params.unfinishedItemCount > 0) return "items";
  if (params.itemCount === 0 && params.openDeliverableCount > 0) return "deliverables";
  if (params.itemCount > 0 || params.decisionCount > 0) return "items";
  if (params.deliverableCount > 0) return "deliverables";
  if (params.subtaskCount > 0) return "subtasks";
  return "info";
}
