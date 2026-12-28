import type { BackgroundTask, MatterSummary, PartnerCreationState } from "../../packages/agent/protocol.ts";
import { isExplicitPartnerCreationRequest } from "../../packages/agent/partner-intent.ts";
import type { AgentDraft } from "./agent-draft.ts";

type LegacyPartnerCreationTask = BackgroundTask & { partnerCreation?: PartnerCreationState };

function readPartnerCreation(summary?: MatterSummary): PartnerCreationState | undefined {
  return (summary?.task as LegacyPartnerCreationTask | undefined)?.partnerCreation;
}

// A plain creation request can ask for a card. Preserve structured chat commands and references.
export function shouldStartPartnerCreation(draft: AgentDraft): boolean {
  return !draft.command && !draft.replyTo && !draft.task && !draft.skills?.length
    && !draft.contextRefs?.length && !draft.quotes?.length && !draft.attachments.length
    && isExplicitPartnerCreationRequest(draft.text);
}

// A push, the RPC response and the task inspector can arrive out of order.
export function newestPartnerTask(a?: MatterSummary, b?: MatterSummary): BackgroundTask | undefined {
  const aCreation = readPartnerCreation(a);
  const bCreation = readPartnerCreation(b);
  if (!aCreation) return bCreation ? b?.task : undefined;
  if (!bCreation || bCreation.revision < aCreation.revision) return a?.task;
  if (aCreation.revision === bCreation.revision
    && (a?.task.updatedAt ?? 0) > (b?.task.updatedAt ?? 0)) return a?.task;
  return b?.task;
}
