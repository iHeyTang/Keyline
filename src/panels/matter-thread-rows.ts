import type { MatterAutonomousWorkModel } from "../shared/matter-autonomous-work.ts";
import type { MatterThreadEntry } from "../shared/matter-thread-order.ts";
import type { MatterTimelinePresentation } from "../shared/matter-thread-presentation.ts";
import type { InterleavedThreadItem } from "../shared/matter-thread-receipts.ts";
import type { VirtualRow } from "./virtual-thread.ts";

type ThreadItem = InterleavedThreadItem<MatterThreadEntry> | { kind: "gap" } | { kind: "initial" };

export interface AutonomousThreadRowMeta {
  groupId: string;
  role: "head" | "middle" | "tail";
  collapsed: boolean;
  hasNext: boolean;
}

export interface MatterThreadRow extends VirtualRow {
  item: ThreadItem;
  autonomousStep?: AutonomousThreadRowMeta;
}

export function matterThreadRows(
  items: readonly ThreadItem[],
  presentations: ReadonlyMap<string, MatterTimelinePresentation>,
  rootId: string,
  includeRoot: boolean,
  autonomousWork?: MatterAutonomousWorkModel,
  collapsedChains?: ReadonlySet<string>,
) {
  const rows: MatterThreadRow[] = [];
  let previousAssistant = false;
  let previousAutonomousGroupId: string | undefined;
  let promptId = includeRoot ? rootId : undefined;
  if (includeRoot) rows.push({ key: rootId, promptId, estimate: 94, item: { kind: "initial" } });
  for (const item of items) {
    // Decide spacing from the complete visible sequence, before windowing.
    // A mounted sibling can disappear at the edge of the overscan region.
    let assistant = false;
    let currentAutonomousGroupId: string | undefined;
    if (item.kind === "gap") {
      rows.push({ key: "history-gap", estimate: 48, item });
      promptId = undefined;
    } else if (item.kind === "receipt") {
      rows.push({ key: item.receipt.id, estimate: 56, promptId, item });
    } else if (item.kind === "entry") {
      const entry = item.entry;
      if (autonomousWork?.foldedTriggerEntryIds.has(entry.id)) continue;
      const placement = autonomousWork?.roundByEntryId.get(entry.id);
      if (placement) {
        const { group, round, role } = placement;
        const collapsed = Boolean(collapsedChains?.has(group.tailTaskId));
        if (collapsed && role !== "tail") continue;
        assistant = true;
        currentAutonomousGroupId = group.tailTaskId;
        const continuesSameChain = !collapsed && previousAutonomousGroupId === group.tailTaskId;
        if (continuesSameChain && rows.length > 0) {
          const prev = rows[rows.length - 1]!;
          if (prev.autonomousStep && prev.autonomousStep.groupId === group.tailTaskId) {
            prev.autonomousStep.hasNext = true;
          }
        }
        const estimate = collapsed
          ? 228
          : role === "head"
            ? 148
            : role === "tail"
              ? 210
              : 108;
        rows.push({
          key: entry.id,
          promptId,
          item,
          taskId: round.taskId,
          ...(collapsed ? {
            foldedTaskIds: group.taskIds,
            absorbsKeys: group.rounds.map((r) => r.entry?.id).filter((id): id is string => Boolean(id)),
          } : {}),
          estimate,
          autonomousStep: {
            groupId: group.tailTaskId,
            role,
            collapsed,
            hasNext: false,
          },
        });
      } else if (entry.kind === "timeline") {
        const event = entry.item;
        const kind = presentations.get(event.id)?.kind;
        if (kind === "hidden") continue;
        if (kind === "user_bubble") promptId = event.id;
        assistant = kind === "followup" || kind === "agent_message";
        rows.push({
          key: event.id, promptId, item,
          taskId: assistant ? event.taskId : undefined,
          estimate: kind === "system_notice" ? 36 : kind === "user_bubble" ? 90 : 228,
        });
      } else {
        assistant = entry.kind !== "run_segment";
        rows.push({ key: entry.id, estimate: 218, promptId, item, taskId: entry.kind === "root_report" ? rootId : undefined });
      }
    }
    const isSameChainContinuation = Boolean(currentAutonomousGroupId && currentAutonomousGroupId === previousAutonomousGroupId);
    if (previousAssistant && assistant && !isSameChainContinuation) {
      rows[rows.length - 1]!.spaceBefore = true;
    }
    previousAssistant = assistant;
    previousAutonomousGroupId = currentAutonomousGroupId;
  }
  return rows;
}
