import type { DatabaseSync } from "node:sqlite";
import type { BackgroundTask, MatterTimelineItem, PartnerCreationState } from "./protocol.ts";

/** Only older, host-owned matters bypass normal scheduling. A reply card does not own a task. */
export function legacyPartnerCreation(state?: PartnerCreationState): PartnerCreationState | undefined {
  return state?.replyRunId ? undefined : state;
}

// Keep streaming prose visible, but never expose the model's unvalidated JSON profile.
export function shouldBufferDraft(partial: string): boolean {
  return /^\s*\{/.test(partial) || /^ {0,3}(?:`{3,}|~{3,})[ \t]*(?:keyline-card|json)/im.test(partial);
}

export const LEGACY_PARTNER_CREATION = `(partner_creation_json IS NOT NULL AND
  COALESCE(CASE WHEN json_valid(partner_creation_json) THEN json_extract(partner_creation_json, '$.replyRunId') END, '') = '')`;

/** Keep the mutable profile and controls in the task. Both replies only carry its reference. */
export function partnerCreationReply(taskId: string, runId?: string): string {
  return ["```keyline-card", JSON.stringify({ type: "partner_creation", taskId, runId }), "```"].join("\n");
}

/** Older clients wrote a fixed acknowledgement on their local (non-injected) turn.
 * Do not infer ownership from the text alone, or alter another agent's actual reply. */
export function projectLegacyPartnerReply(db: DatabaseSync, message: {
  id: string; runId: string; text: string;
}): string {
  if (message.text !== "已建立伙伴创建任务，确认名片后才会保存伙伴。") return message.text;
  const row = db.prepare(`SELECT t.id FROM runs r JOIN background_tasks t ON t.request_id = r.request_id
    WHERE r.id = ? AND r.assistant_id = ? AND r.reinject = 0 AND r.status = 'completed'
      AND r.background_task_id IS NULL AND r.foreground_task_id IS NULL AND r.runtime_kind IS NULL
      AND ${LEGACY_PARTNER_CREATION} AND t.source_run_id = r.id AND t.source_message_id = r.user_id
      AND t.channel_id = r.channel_id`).get(message.runId, message.id);
  return typeof row?.id === "string" ? partnerCreationReply(row.id) : message.text;
}

/** Display accepted edits as user turns without sending actionable mail or scheduling followups. */
export function partnerCreationTimeline(task: BackgroundTask): MatterTimelineItem[] {
  return (legacyPartnerCreation(task.partnerCreation)?.instructions ?? []).map(({ id, at, text }) => ({
    id: `mail:${id}`, kind: "mail", subKind: "boss_instruction", taskId: task.id,
    at: Math.min(at, (task.finishedAt ?? task.updatedAt) - 1), title: "补充指示", body: text,
  }));
}
