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

const EXTERNAL_HTTP_RE = /^https?:\/\//i;
const LOCAL_KEYLINE_DOC_OR_ART_RE = /^keyline:\/\/(?:doc|artifact)\//i;

/**
 * Filter out local Keyline docs/artifacts (managed by the dedicated "Files" tab)
 * and local Git commits / local-only branch names (managed by Git / Worktree),
 * keeping only real external deliverables/links (MR/PR or external https:// links).
 */
export function isExternalLedgerDeliverable(
  del: Pick<MatterLedgerDeliverable, "id" | "kind" | "href">,
): boolean {
  const href = del.href?.trim();
  if (href && LOCAL_KEYLINE_DOC_OR_ART_RE.test(href)) return false;
  if (del.id && (del.id.startsWith("doc:") || del.id.startsWith("art:"))) return false;
  if (del.kind === "commit") return false;
  if (del.kind === "branch" && (!href || !EXTERNAL_HTTP_RE.test(href))) return false;
  if ((del.kind === "doc" || del.kind === "artifact") && (!href || !EXTERNAL_HTTP_RE.test(href))) {
    return false;
  }
  return true;
}

export function isOpenMergeDeliverable(
  del: Pick<MatterLedgerDeliverable, "kind" | "status">,
): boolean {
  return (del.kind === "mr" || del.kind === "pr")
    && (del.status === "open" || del.status === "draft");
}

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
  externalDeliverables: MatterLedgerDeliverable[];
  totalDeliverables: number;
  openDeliverableCount: number;
  draftDeliverableCount: number;
  decisionCount: number;
  hasScopeDrift: boolean;
  openLoopCount: number;
  overviewBadgeCount: number | undefined;
  activeFocusItem?: MatterLedgerItem;
  headerChipLabel: string;
  headerChipTone: LedgerTone | null;
  headerChipSection: MatterOverviewSectionId;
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
      externalDeliverables: [],
      totalDeliverables: 0,
      openDeliverableCount: 0,
      draftDeliverableCount: 0,
      decisionCount: 0,
      hasScopeDrift: false,
      openLoopCount: 0,
      overviewBadgeCount: undefined,
      headerChipLabel: "",
      headerChipTone: null,
      headerChipSection: "info",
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

  const externalDeliverables = ledger.deliverables.filter((del) => isExternalLedgerDeliverable(del));
  let openDeliverableCount = 0;
  let draftDeliverableCount = 0;
  for (const del of externalDeliverables) {
    if (isOpenMergeDeliverable(del)) {
      if (del.status === "draft") draftDeliverableCount += 1;
      openDeliverableCount += 1;
    }
  }

  for (const delta of ledger.turnDeltas ?? []) {
    deltaByTaskId.set(delta.taskId, delta);
  }

  const totalItems = ledger.items.length;
  const totalDeliverables = externalDeliverables.length;
  const decisionCount = ledger.decisions.length;
  const unfinishedCount = partialCount + inProgressCount + todoCount + blockedCount;
  const hasContent = totalItems > 0 || totalDeliverables > 0;
  const hasScopeDrift = Boolean(ledger.scopeDrift);
  const openLoopCount = unfinishedCount + openDeliverableCount;
  const overviewBadgeCount = unfinishedCount > 0
    ? unfinishedCount
    : (openDeliverableCount > 0 ? openDeliverableCount : undefined);
  const activeFocusItem = ledger.activeFocusItemId
    ? ledger.items.find((it) => it.id === ledger.activeFocusItemId)
    : undefined;

  let headerChipLabel = "";
  let headerChipTone: LedgerTone | null = null;
  let headerChipSection: MatterOverviewSectionId = totalItems > 0
    ? "items"
    : totalDeliverables > 0
      ? "links"
      : "info";

  if (hasScopeDrift) {
    headerChipLabel = tr("偏离主线 · 可拆分", "Scope Drift · Split");
    headerChipTone = "warn";
    headerChipSection = "items";
  } else if (blockedCount > 0) {
    headerChipLabel = openDeliverableCount > 0
      ? tr("{blocked} 阻塞 · {open} 未合入", "{blocked} blocked · {open} unmerged", {
          blocked: blockedCount,
          open: openDeliverableCount,
        })
      : tr("{count} 项阻塞", "{count} blocked", { count: blockedCount });
    headerChipTone = "error";
    headerChipSection = "items";
  } else if (openDeliverableCount > 0) {
    headerChipLabel = tr("{count} 个未合入", "{count} unmerged", { count: openDeliverableCount });
    headerChipTone = "busy";
    headerChipSection = "links";
  } else if (unfinishedCount > 0) {
    headerChipLabel = tr("待办 {count}", "{count} to do", { count: unfinishedCount });
    headerChipTone = "muted";
    headerChipSection = "items";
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
        ? tr("{count} 个未合入 MR/PR", "1 unmerged MR/PR", { count: openDeliverableCount })
        : tr("{count} 个未合入 MR/PR", "{count} unmerged MRs/PRs", { count: openDeliverableCount }),
    );
  } else if (totalDeliverables > 0) {
    globalParts.push(
      totalDeliverables === 1
        ? tr("{count} 个外部链接", "1 external link", { count: totalDeliverables })
        : tr("{count} 个外部链接", "{count} external links", { count: totalDeliverables }),
    );
  }
  const compactGlobalLabel = globalParts.join(" · ");

  const openLoopParts: string[] = [];
  if (blockedCount > 0) {
    openLoopParts.push(
      blockedCount === 1
        ? tr("{count} 项阻塞", "1 blocked", { count: blockedCount })
        : tr("{count} 项阻塞", "{count} blocked", { count: blockedCount }),
    );
  }
  if (openDeliverableCount > 0) {
    openLoopParts.push(
      openDeliverableCount === 1
        ? tr("{count} 个未合入", "1 unmerged", { count: openDeliverableCount })
        : tr("{count} 个未合入", "{count} unmerged", { count: openDeliverableCount }),
    );
  }
  const nonBlockedOpen = partialCount + inProgressCount + todoCount;
  if (nonBlockedOpen > 0) {
    openLoopParts.push(
      nonBlockedOpen === 1
        ? tr("{count} 项待办", "1 to do", { count: nonBlockedOpen })
        : tr("{count} 项待办", "{count} to do", { count: nonBlockedOpen }),
    );
  }
  const openLoopWarning = openLoopParts.length > 0
    ? openLoopParts.join(" · ")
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
    externalDeliverables,
    totalDeliverables,
    openDeliverableCount,
    draftDeliverableCount,
    decisionCount,
    hasScopeDrift,
    openLoopCount,
    overviewBadgeCount,
    ...(activeFocusItem ? { activeFocusItem } : {}),
    headerChipLabel,
    headerChipTone,
    headerChipSection,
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

export type MatterOverviewSectionId = "items" | "links" | "subtasks" | "info";
