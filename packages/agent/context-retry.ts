import {
  createAssistantMessageEventStream, isContextOverflow, type Api, type AssistantMessage,
  type AssistantMessageEvent, type AssistantMessageEventStream, type Model,
} from "@earendil-works/pi-ai";
import { assistantTemplate } from "./model.ts";

type StartStream = (attempt: number, previousError?: string) =>
  AssistantMessageEventStream | Promise<AssistantMessageEventStream>;
type AttemptEvent = AssistantMessageEvent | { type: "end"; message: AssistantMessage };

const MAX_RETRIES = 2;

export function isWindowError(message: AssistantMessage) {
  const text = message.errorMessage ?? "";
  if (text.includes("本轮所需的上下文超过模型预算。")) return true;
  if (/\b429\b|rate[ _-]?limit|quota|tokens? per minute|\bTPM\b/i.test(text)) return false;
  if (/context[_ ](?:length|window)[_ ]exceeded/i.test(text)) return true;
  // pi-ai also classifies a bare HTTP 413 as overflow. An upload or proxy byte
  // limit alone does not establish that shortening the model context can help.
  return /\b(?:context|prompt|input|messages)\b/i.test(text) &&
    isContextOverflow(message) &&
    /(?:too long|exceed|greater than|longer than|maximum|reduce the length|range of input length)/i.test(text) &&
    !/request_too_large|maximum (?:request |body )?size|payload too large/i.test(text);
}

async function* readAttempt(
  model: Model<Api>, open: () => ReturnType<StartStream>, signal?: AbortSignal,
): AsyncGenerator<AttemptEvent> {
  let partial: AssistantMessage | undefined;
  try {
    signal?.throwIfAborted();
    const stream = await open();
    for await (const event of stream) {
      if ("partial" in event) partial = event.partial;
      yield event;
      if (event.type === "done" || event.type === "error") return;
    }
    // pi-ai also accepts end(message) without an explicit terminal event.
    yield { type: "end", message: await stream.result() };
  } catch (error) {
    const reason = signal?.aborted || (error instanceof Error && error.name === "AbortError") ? "aborted" : "error";
    const errorMessage = error instanceof Error ? error.message : String(error);
    yield { type: "error", reason, error: { ...(partial ?? assistantTemplate(model)), stopReason: reason, errorMessage } };
  }
}

export function streamWithContextRetry(model: Model<Api>, start: StartStream, signal?: AbortSignal) {
  const output = createAssistantMessageEventStream();
  async function forward() {
    let previousError: string | undefined;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      let pendingStart: Extract<AssistantMessageEvent, { type: "start" }> | undefined;
      let published = false;
      for await (const event of readAttempt(model, () => start(attempt, previousError), signal)) {
        if (event.type === "start") {
          pendingStart = event;
          continue;
        }
        const failure = event.type === "error" && event.reason === "error" ? event.error :
          event.type === "end" && event.message.stopReason === "error" ? event.message : undefined;
        if (failure && !published && !signal?.aborted && attempt < MAX_RETRIES && isWindowError(failure)) {
          previousError = failure.errorMessage;
          break;
        }
        if (pendingStart) {
          output.push(pendingStart);
          pendingStart = undefined;
        }
        if (event.type === "end") {
          output.end(event.message);
          return;
        }
        output.push(event);
        published = true;
        if (event.type === "done" || event.type === "error") {
          output.end();
          return;
        }
      }
    }
  }
  void forward();
  return output;
}
