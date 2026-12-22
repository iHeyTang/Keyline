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
) {
  const rows: MatterThreadRow[] = [];
  let promptId = includeRoot ? rootId : undefined;
  if (includeRoot) rows.push({ key: rootId, promptId, estimate: 94, item: { kind: "initial" } });
  for (const item of items) {
    if (item.kind === "gap") {
      rows.push({ key: "history-gap", estimate: 48, item });
      promptId = undefined;
    } else if (item.kind === "receipt") {
      rows.push({ key: item.receipt.id, estimate: 56, promptId, item });
    } else if (item.kind === "entry") {
      const entry = item.entry;
      if (entry.kind === "timeline") {
        const event = entry.item;
        const kind = presentations.get(event.id)?.kind;
        if (kind === "hidden") continue;
        if (kind === "user_bubble") promptId = event.id;
        rows.push({
          key: event.id, promptId, item,
          taskId: kind === "followup" || kind === "agent_message" ? event.taskId : undefined,
          estimate: kind === "system_notice" ? 36 : kind === "user_bubble" ? 90 : 228,
        });
      } else {
        rows.push({ key: entry.id, estimate: 218, promptId, item, taskId: entry.kind === "root_report" ? rootId : undefined });
      }
    }
  }
  return rows;
}
