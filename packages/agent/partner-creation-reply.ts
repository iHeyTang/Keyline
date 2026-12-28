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

export const LEGACY_PARTNER_CREATION = `0`;

/** Keep the mutable profile and controls in the task. Both replies only carry its reference. */
export function partnerCreationReply(taskId: string, runId?: string): string {
  return ["```keyline-card", JSON.stringify({ type: "partner_creation", taskId, runId }), "```"].join("\n");
}

export function projectLegacyPartnerReply(_db: DatabaseSync, message: {
  id: string; runId: string; text: string;
}): string {
  return message.text;
}

export function partnerCreationTimeline(_task: BackgroundTask): MatterTimelineItem[] {
  return [];
}
