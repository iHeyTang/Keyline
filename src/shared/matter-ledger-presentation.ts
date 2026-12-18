import type {
  MatterLedgerDecisionKind,
  MatterLedgerDeliverable,
  MatterLedgerDeliverableStatus,
  MatterLedgerItem,
  MatterLedgerItemStatus,
  MatterLedgerTurnDelta,
  MatterWorkingLedger,
} from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export type LedgerTone = "done" | "ready" | "busy" | "accent" | "warn" | "muted" | "error";

export const LEDGER_ITEM_STATUS_META: Record<
  MatterLedgerItemStatus,
  { label: string; shortLabel: string; tone: LedgerTone }
> = {
  done: {
    get label() { return tr("已完成", "Done"); },
    get shortLabel() { return tr("完成", "Done"); },
    tone: "done",
  },
  partial: {
    get label() { return tr("部分完成", "Partially Done"); },
    get shortLabel() { return tr("部分", "Partial"); },
    tone: "warn",
  },
  in_progress: {
    get label() { return tr("进行中", "In Progress"); },
    get shortLabel() { return tr("进行中", "In Progress"); },
    tone: "busy",
  },
  todo: {
    get label() { return tr("待开始", "To Do"); },
    get shortLabel() { return tr("待开始", "To Do"); },
    tone: "muted",
  },
  deferred: {
    get label() { return tr("已暂缓", "Deferred"); },
    get shortLabel() { return tr("暂缓", "Deferred"); },
    tone: "muted",
  },
  blocked: {
    get label() { return tr("已阻塞", "Blocked"); },
    get shortLabel() { return tr("阻塞", "Blocked"); },
    tone: "error",
  },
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
  draft: { get label() { return tr("草稿", "Draft"); }, tone: "warn" },
  open: { get label() { return tr("未合入", "Open"); }, tone: "busy" },
  merged: { get label() { return tr("已合入", "Merged"); }, tone: "done" },
  closed: { get label() { return tr("已关闭", "Closed"); }, tone: "muted" },
  ready: { get label() { return tr("已生成", "Ready"); }, tone: "done" },
  unknown: { get label() { return tr("待核对", "Needs Check"); }, tone: "muted" },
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
  decided: { get label() { return tr("拍板", "Decided"); }, tone: "accent" },
  deferred: { get label() { return tr("暂缓", "Deferred"); }, tone: "warn" },
  constraint: { get label() { return tr("约定", "Constraint"); }, tone: "muted" },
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
  hasScopeDrift: boolean;
  openLoopCount: number;
  activeFocusItem?: MatterLedgerItem;
  headerChipLabel: string;
  headerChipTone: LedgerTone | null;
  headerChipTab: MatterOverviewTabId;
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
      hasScopeDrift: false,
      openLoopCount: 0,
      headerChipLabel: "",
      headerChipTone: null,
      headerChipTab: "info",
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
  const hasContent = totalItems > 0 || totalDeliverables > 0;
  const hasScopeDrift = Boolean(ledger.scopeDrift);
  const openLoopCount = unfinishedCount + openDeliverableCount;
  const activeFocusItem = ledger.activeFocusItemId
    ? ledger.items.find((it) => it.id === ledger.activeFocusItemId)
    : undefined;

  let headerChipLabel = "";
  let headerChipTone: LedgerTone | null = null;
  let headerChipTab: MatterOverviewTabId = totalItems > 0
    ? "items"
    : totalDeliverables > 0
      ? "deliverables"
      : "info";

  if (hasScopeDrift) {
    headerChipLabel = tr("偏离主线 · 可拆分", "Scope Drift · Split");
    headerChipTone = "warn";
    headerChipTab = "items";
  } else if (blockedCount > 0) {
    headerChipLabel = openDeliverableCount > 0
      ? tr("{blocked} 阻塞 · {open} 未合入", "{blocked} blocked · {open} unmerged", {
          blocked: blockedCount,
          open: openDeliverableCount,
        })
      : tr("{count} 项阻塞", "{count} blocked", { count: blockedCount });
    headerChipTone = "error";
    headerChipTab = "items";
  } else if (openDeliverableCount > 0) {
    headerChipLabel = tr("{count} 个未合入", "{count} unmerged", { count: openDeliverableCount });
    headerChipTone = "busy";
    headerChipTab = "deliverables";
  } else if (unfinishedCount > 0) {
    headerChipLabel = tr("待办 {count}", "{count} to do", { count: unfinishedCount });
    headerChipTone = "muted";
    headerChipTab = "items";
  }

  const globalParts: string[] = [];
  if (totalItems > 0) {
    globalParts.push(
      totalItems === 1
        ? tr("共 {total} 项（{done} 完成）", "1 item ({done} done)", { total: totalItems, done: doneCount })
        : tr("共 {total} 项（{done} 完成）", "{total} items ({done} done)", { total: totalItems, done: doneCount }),
    );
  }
  if (openDeliverableCount > 0) {
    globalParts.push(
      openDeliverableCount === 1
        ? tr("{count} 个未合入产出", "1 open deliverable", { count: openDeliverableCount })
        : tr("{count} 个未合入产出", "{count} open deliverables", { count: openDeliverableCount }),
    );
  } else if (totalDeliverables > 0) {
    globalParts.push(
      totalDeliverables === 1
        ? tr("{count} 个产出", "1 deliverable", { count: totalDeliverables })
        : tr("{count} 个产出", "{count} deliverables", { count: totalDeliverables }),
    );
  }
  const compactGlobalLabel = globalParts.join(" · ");

  const openLoopParts: string[] = [];
  if (openDeliverableCount > 0) {
    openLoopParts.push(
      openDeliverableCount === 1
        ? tr("{count} 个外部产出尚未合入", "1 external deliverable not yet merged", { count: openDeliverableCount })
        : tr("{count} 个外部产出尚未合入", "{count} external deliverables not yet merged", { count: openDeliverableCount }),
    );
  }
  if (blockedCount > 0) {
    openLoopParts.push(
      blockedCount === 1
        ? tr("{count} 项阻塞", "1 blocked", { count: blockedCount })
        : tr("{count} 项阻塞", "{count} blocked", { count: blockedCount }),
    );
  }
  if (partialCount + inProgressCount > 0) {
    const pendingCount = partialCount + inProgressCount;
    openLoopParts.push(
      pendingCount === 1
        ? tr("{count} 项待补全", "1 incomplete", { count: pendingCount })
        : tr("{count} 项待补全", "{count} incomplete", { count: pendingCount }),
    );
  }
  if (todoCount > 0) {
    openLoopParts.push(
      todoCount === 1
        ? tr("{count} 项待开始", "1 to do", { count: todoCount })
        : tr("{count} 项待开始", "{count} to do", { count: todoCount }),
    );
  }
  const openLoopWarning = openLoopParts.length > 0
    ? tr("未闭环：{details}", "Open loops: {details}", { details: openLoopParts.join(" · ") })
    : null;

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
    hasScopeDrift,
    openLoopCount,
    ...(activeFocusItem ? { activeFocusItem } : {}),
    headerChipLabel,
    headerChipTone,
    headerChipTab,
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
  const delSuffix = linked.length > 0
    ? tr("（关联产出：{items}）", " (linked deliverables: {items})", {
      items: linked.join(tr("、", ", ")),
    })
    : "";
  if (item.status === "deferred") {
    return tr(
      "现在解除暂缓，开始处理工作项「{title}」{delSuffix}：",
      "Un-defer and start working on item \"{title}\"{delSuffix}:",
      { title: item.title, delSuffix },
    );
  }
  return tr(
    "围绕工作项「{title}」{delSuffix}继续推进：",
    "Continue working on item \"{title}\"{delSuffix}:",
    { title: item.title, delSuffix },
  );
}

export function buildVerifyDeliverablesPrompt(deliverables: readonly MatterLedgerDeliverable[]): string {
  const targets = deliverables
    .filter((d) => d.kind === "mr" || d.kind === "pr" || d.kind === "branch" || d.status === "open" || d.status === "draft" || d.status === "unknown")
    .slice(0, 10);
  const list = (targets.length > 0 ? targets : deliverables.slice(0, 10))
    .map((d) => d.label)
    .join(tr("、", ", "));
  return tr(
    "请核对以下外部产出的最新远端状态（草稿 / 待合入 / 已合入 / 已关闭），并调用 matter_ledger_update 同步更新任务概览：{list}。",
    "Please verify the latest remote status (draft / open / merged / closed) for the following external deliverables and call matter_ledger_update to sync the task overview: {list}.",
    { list },
  );
}

export function buildSyncLedgerPrompt(): string {
  return tr(
    "请基于本任务目前的全部对话与改动，梳理出完整的事项清单（区分已完成 / 部分完成 / 进行中 / 暂缓 / 阻塞）、所有关联的外部产出（MR/PR/分支/文档及其状态）以及已拍板或暂缓的决策，调用 matter_ledger_update 写入任务概览，并用一句简短确认回复即可。",
    "Based on all conversation history and changes in this task so far, compile a complete checklist of items (categorized as done / partial / in_progress / deferred / blocked), all linked external deliverables (MR/PR/branch/doc and their status), and any decided or deferred decisions. Call matter_ledger_update to update the task overview, and reply with a brief one-sentence confirmation.",
  );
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
  decisionCount?: number;
}): MatterOverviewTabId {
  if (params.unfinishedItemCount > 0) return "items";
  if (params.itemCount === 0 && params.openDeliverableCount > 0) return "deliverables";
  if (params.itemCount > 0) return "items";
  if (params.deliverableCount > 0) return "deliverables";
  if (params.subtaskCount > 0) return "subtasks";
  return "info";
}
