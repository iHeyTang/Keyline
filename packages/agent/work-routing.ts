import { enforceProviderBudget, tokenLimit } from "./context.ts";
import type { connect } from "./model.ts";
import { boundText } from "./protocol.ts";

const instructions = [
  "Keyline task routing. Decide how to handle the user's current request in a single conversation.",
  "For work that takes several independent steps, choose background whenever the user can keep chatting while it runs. This starts now and returns the result to this chat. Review of several supplied files, multi-source research, and multi-stage transformations are good candidates. Choose foreground only if the user needs the entire result now, or if progress depends on an immediate decision or confirmation. Choose chat for ordinary answers, discussion, and status questions.",
  "Choose split when the quick part can be answered without the files or steps needed by a substantial independent part. Copy the exact quick request from the user's text as immediate. Name and describe only the separate independent job in title and brief. Respect explicit timing and placement. Schedule requests belong in chat.",
  'Return JSON: {"mode":"chat|foreground|background|split","title":"short title in the user’s language","brief":"for split","immediate":"exact quick request for split"}.',
].join("\n");

export async function routeWork(
  api: ReturnType<typeof connect>, request: string, attachmentCount: number, steps: number, signal: AbortSignal,
) {
  const budget = tokenLimit(api.model);
  const result = await api.models.completeSimple(api.model, {
    systemPrompt: instructions,
    messages: [{
      role: "user", timestamp: Date.now(),
      content: JSON.stringify({ request: boundText(request, 4_000), attachmentCount, stepsAlreadyTaken: steps }),
    }],
  }, {
    apiKey: api.apiKey, fetch: api.transport, identity: { attribution: null },
    signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]), maxRetries: 0,
    maxTokens: 300, onPayload: (payload) => enforceProviderBudget(payload, budget.input),
  });
  if (result.stopReason !== "stop") return;
  const text = result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("").trim();
  const json = text.match(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i)?.[1] ?? text;
  const route: unknown = JSON.parse(json);
  if (!route || typeof route !== "object") return;
  const { mode, title, brief, immediate } = route as Record<string, unknown>;
  if ((mode !== "foreground" && mode !== "background" && mode !== "split") || typeof title !== "string" || !title.trim()) return;
  return {
    mode, title: boundText(title.trim(), 200),
    brief: typeof brief === "string" ? boundText(brief.trim(), 3_000) : "",
    immediate: typeof immediate === "string" ? immediate.trim() : "",
  };
}
