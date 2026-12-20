import type { BackgroundTask, MatterSummary } from "../../packages/agent/protocol.ts";
import { isExplicitPartnerCreationRequest } from "../../packages/agent/partner-intent.ts";
import type { AgentDraft } from "./agent-draft.ts";

// Only intercept a direct, plain-language request. Routing a structured prompt
// through the brief-only RPC would lose attachments, skills or quoted context.
export function shouldStartPartnerCreation(draft: AgentDraft): boolean {
  return !draft.command && !draft.replyTo && !draft.task && !draft.skills?.length
    && !draft.contextRefs?.length && !draft.attachments.length
    && isExplicitPartnerCreationRequest(draft.text);
}

// A push, the RPC response and the task inspector can arrive out of order.
export function newestPartnerTask(a?: MatterSummary, b?: MatterSummary): BackgroundTask | undefined {
  if (!a?.task.partnerCreation) return b?.task.partnerCreation ? b.task : undefined;
  if (!b?.task.partnerCreation || b.task.partnerCreation.revision < a.task.partnerCreation.revision) return a.task;
  if (a.task.partnerCreation.revision === b.task.partnerCreation.revision
    && a.task.updatedAt > b.task.updatedAt) return a.task;
  return b.task;
}
