import type { MatterAutonomousWorkModel } from "../shared/matter-autonomous-work.ts";
import type { MatterThreadEntry } from "../shared/matter-thread-order.ts";
import type { MatterTimelinePresentation } from "../shared/matter-thread-presentation.ts";
import type { InterleavedThreadItem } from "../shared/matter-thread-receipts.ts";
import type { VirtualRow } from "./virtual-thread.ts";

type ThreadItem = InterleavedThreadItem<MatterThreadEntry> | { kind: "gap" } | { kind: "initial" };
export interface MatterThreadRow extends VirtualRow {
  item: ThreadItem;
}

export function matterThreadRows(
  items: readonly ThreadItem[],
  presentations: ReadonlyMap<string, MatterTimelinePresentation>,
  rootId: string,
  includeRoot: boolean,
  autonomousWork?: MatterAutonomousWorkModel,
) {
  const rows: MatterThreadRow[] = [];
  let previousAssistant = false;
  let promptId = includeRoot ? rootId : undefined;
  if (includeRoot) rows.push({ key: rootId, promptId, estimate: 94, item: { kind: "initial" } });
  for (const item of items) {
    // Decide spacing from the complete visible sequence, before windowing.
    // A mounted sibling can disappear at the edge of the overscan region.
    let assistant = false;
    if (item.kind === "gap") {
      rows.push({ key: "history-gap", estimate: 48, item });
      promptId = undefined;
    } else if (item.kind === "receipt") {
      rows.push({ key: item.receipt.id, estimate: 56, promptId, item });
    } else if (item.kind === "entry") {
      const entry = item.entry;
      if (autonomousWork?.foldedEntryIds.has(entry.id)) continue;
      const autoGroup = autonomousWork?.groupByAnchorEntryId.get(entry.id);
      if (autoGroup) {
        assistant = true;
        const tailTaskId = autoGroup.rounds[autoGroup.rounds.length - 1]?.taskId;
        const estimate = autoGroup.phase === "running" || autoGroup.phase === "waiting"
          ? (autoGroup.tailStreamingFinal ? 186 : 112)
          : 228;
        rows.push({
          key: autoGroup.id,
          promptId,
          item,
          taskId: tailTaskId,
          foldedTaskIds: autoGroup.taskIds,
          estimate,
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
    if (previousAssistant && assistant) rows[rows.length - 1]!.spaceBefore = true;
    previousAssistant = assistant;
  }
  return rows;
}
