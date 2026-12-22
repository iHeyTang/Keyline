import { createHash } from "node:crypto";
import { connectorPrincipal } from "./connectors/connector-inbox.ts";
import type { ConnectorTriggerPayload } from "./connectors/connector-manager.ts";
import type { RuntimeContextUsage } from "./runtime-adapter.ts";

/** Derived only from a validated inbound delivery, never a caller-supplied message origin. */
export function groupContextScope(
  payload: Pick<ConnectorTriggerPayload, "channelLink" | "channelId" | "agentId" | "binding" | "endpoint" | "event">,
  inThread: boolean,
): string | undefined {
  const { channelLink: link, agentId, channelId, binding, endpoint, event } = payload;
  if (link.sourceKind !== "group" || event.sourceKind !== "group"
    || !link.id || !binding.id || !event.externalChatId
    || channelId !== link.channelId || agentId !== link.agentId || agentId !== binding.agentId
    || link.endpointId !== endpoint.id || binding.endpointId !== endpoint.id
    || (event.endpointId && event.endpointId !== endpoint.id)
    || event.platform !== endpoint.platform || link.platform !== event.platform
    || link.externalChatId !== event.externalChatId
    || (link.externalThreadId && link.externalThreadId !== event.externalThreadId?.trim())) return undefined;
  // A quoted message on the main timeline need not be a thread.
  const thread = link.externalThreadId || (inThread
    ? event.externalThreadId || event.rootMessageId || (typeof event.replyContext?.rootId === "string" && event.replyContext.rootId)
      || event.parentMessageId || event.externalMessageId || event.externalEventId
    : "");
  return createHash("sha256").update(JSON.stringify([
    "trusted_external", connectorPrincipal(endpoint), binding.id, link.id, channelId, agentId, link.externalChatId, thread,
  ])).digest("hex");
}

export interface GroupContextState extends Partial<RuntimeContextUsage> {
  scope: string;
  anchorRunId: string;
  turns: number;
  rotated?: "window" | "input" | "turns";
  excludeHistory?: boolean;
}

/** Safe to carry across broker restarts. Contains no messages or generated summary. */
export interface GroupContextAttempt extends GroupContextState {
  /** Only a task-scoped binding may be changed by a matter follow-up. */
  matterId?: string;
  prior?: { id: string; externalSessionId: string; updatedAt: number };
  resumeSessionId?: string;
  externalSessionId?: string;
  providerId: string;
  cwd: string;
}

export function groupRotationReason(previous: GroupContextState): GroupContextState["rotated"] {
  // Don't churn sessions on a single heavy turn or a large fixed prefix.
  if (previous.turns < 3) return;
  const { inputTokens, windowTokens } = previous;
  // Never use cumulative billed usage. If a CLI compacts itself, trust the smaller live value.
  if (!inputTokens) return previous.turns >= 20 ? "turns" : undefined;
  if (windowTokens && inputTokens >= windowTokens * .65) return "window";
  if (inputTokens >= 64_000) return "input";
}

export function groupUsageReporter(attempt: GroupContextAttempt | undefined) {
  if (!attempt) return undefined;
  return ({ inputTokens, windowTokens }: RuntimeContextUsage) => {
    if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0) return;
    attempt.inputTokens = inputTokens;
    attempt.windowTokens = windowTokens && Number.isSafeInteger(windowTokens) && windowTokens > 0 ? windowTokens : undefined;
  };
}
