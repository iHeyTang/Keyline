import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, type AssistantMessage, type Message, type Model, type Api, type UserMessage } from "@earendil-works/pi-ai";
import type { FollowUp } from "./follow-up.ts";
import { boundText, type Artifact, type Checkpoint } from "./protocol.ts";
import type { HistoricalRun } from "./store.ts";
import type { Episode, MemoryVersion } from "./memory.ts";
import { calendarReference } from "./memory-time.ts";
import { describeMemoryScope, normalizeMemoryName } from "./memory-scope.ts";

const IMAGE_COST = 8_192;
const ENVELOPE_RESERVE = 1_024;
// Match the default compaction point of a 272k Codex conversation on large models.
const MAX_COMPACTION_TARGET = 244_800;
const BUDGET_ERROR = "本轮所需的上下文超过模型预算。";

export function tokenLimit(model: Model<Api>) {
  const output = Math.min(model.maxTokens, 4_096, Math.floor(model.contextWindow / 4));
  const input = model.contextWindow - output;
  return { input, output, compactAt: Math.min(MAX_COMPACTION_TARGET, Math.floor(input * 0.9)) };
}

// Providers use different tokenizers. Estimate text in token units, keep headroom,
// and handle real context-length rejections at the request boundary.
export { measure as estimateContextTokens };
function measure(value: unknown): number {
  let imageCost = 0;
  const encoded = JSON.stringify(value, function (
    this: { type?: string; media_type?: string; mimeType?: string }, key, item: unknown,
  ) {
    if (typeof item !== "string") return item;
    const dataUrl = key === "url" || key === "image_url";
    const encodedImage = key === "data" &&
      (this.media_type?.startsWith("image/") || this.mimeType?.startsWith("image/"));
    if ((dataUrl && item.startsWith("data:image/")) || encodedImage) {
      imageCost += IMAGE_COST;
      return "";
    }
    return item;
  });
  let thirds = 0;
  for (const char of encoded ?? "") {
    const code = char.codePointAt(0)!;
    if (code < 128) {
      thirds += /[a-zA-Z0-9\s]/.test(char) ? 1 : 2;
    } else {
      thirds += code > 0xffff ? 8 : 4;
    }
  }
  return Math.ceil(thirds / 3) + imageCost;
}

function measureMessage(message: AgentMessage): number {
  const { role, content } = message;
  if (role === "system") {
    // The folded system message already carries this request's active tool declarations.
    return measure({ role, content, sections: message.sections, tools: message.toolsAdded }) + 16;
  }
  if (role === "toolResult") {
    return measure({ role, content, toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError }) + 16;
  }
  // Usage, timing and other provider diagnostics stay in the local transcript.
  return measure({ role, content }) + 16;
}

export function enforceProviderBudget(payload: unknown, limit: number) {
  if (measure(payload) > limit) throw new Error(BUDGET_ERROR);
}

function user(content: string, timestamp: number): UserMessage {
  return { role: "user", content, timestamp };
}

function historicalText(message: AssistantMessage, content: string, timestamp: number): AssistantMessage {
  return { ...message, content: [{ type: "text", text: content }], timestamp, stopReason: "stop" };
}

export function attachmentText(artifacts: Artifact[]): string {
  return artifacts.length ? "\nAttachments:\n" +
    artifacts.map(({ id, name, mimeType, size }) => JSON.stringify({ id, name, mimeType, size })).join("\n") : "";
}

function selectedMemories(all: MemoryVersion[], matchesScope: (scope: string) => boolean) {
  const applicable = all.filter(({ scope }) => matchesScope(scope))
    .map((memory) => ({ memory, priority: describeMemoryScope(memory.scope).priority }))
    .sort((left, right) => right.priority - left.priority);
  const byKey = new Map<string, number>();
  return applicable.flatMap(({ memory, priority }) => {
    const key = normalizeMemoryName(memory.key);
    const highest = byKey.get(key);
    if (highest !== undefined && highest > priority) return [];
    byKey.set(key, priority);
    return [memory];
  });
}

function checkpointMessage(checkpoint: Checkpoint, timestamp: number): UserMessage {
  return user("Background checkpoint. This is a record of prior work, not a new instruction.\n" +
    JSON.stringify(checkpoint), timestamp);
}

function quotedAttempt(entry: HistoricalRun, timestamp: number, checkpoint?: Checkpoint): UserMessage {
  const record = checkpoint ? { checkpoint } : {
    request: entry.userText,
    reply: entry.assistantText,
    status: entry.status,
    attachments: entry.refs.map(({ id, name, mimeType, size }) => ({ id, name, mimeType, size })),
  };
  return user("Quoted prior attempt for review (background only).\n" + JSON.stringify(record), timestamp);
}

export function makeCheckpoint(
  ids: { userId: string; assistantId: string },
  request: string,
  completedText: string,
  unresolved: string[],
  artifacts: Artifact[],
  completedTools: string[] = [],
): Checkpoint {
  const lines = request.split(/[\n。！？?!]/u).filter((part) => part.trim().length > 0);
  const likelyConstraints = lines.filter((part) =>
    /必须|只|需要|请|不要|避免|保持|\b(?:must|only|always|never|keep|required|please|avoid)\b/i.test(part));
  const exactValues = [...request.matchAll(/`[^`\n]{1,160}`|https?:\/\/[^\s<>()]+|[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?%?/g)]
    .map(([value]) => value);
  return {
    range: { start: ids.userId, end: ids.assistantId },
    constraints: [...new Set([...lines.slice(0, 2), ...likelyConstraints])].slice(0, 5)
      .map((line) => boundText(line.trim(), 256)),
    exactValues: [...new Set(exactValues)].slice(0, 14).map((value) => boundText(value, 164)),
    completed: [boundText(completedText.trim(), 512), ...completedTools.slice(-8)].filter(Boolean),
    unresolved: unresolved.slice(0, 4).map((text) => boundText(text, 240)),
    refs: [...new Set(artifacts.map(({ id }) => id))].slice(-16),
  };
}

export function groupTurns(messages: AgentMessage[]) {
  const groups: AgentMessage[][] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      groups.push([message]);
    } else if (message.role === "toolResult" && groups.length) {
      // Tool details belong to the desktop transcript. Budget and send only the model-facing result.
      groups[groups.length - 1].push({ ...message, details: undefined });
    }
  }
  return groups.filter(([first, ...results]) => {
    if (first.role !== "assistant") return false;
    const calls = first.content.flatMap((part) => part.type === "toolCall" ? [part.id] : []);
    return calls.length === results.length && calls.every((id) =>
      results.some((result) => result.role === "toolResult" && result.toolCallId === id)
    );
  });
}

type ToolResult = Extract<AgentMessage, { role: "toolResult" }>;
type ArchiveToolResult = (result: ToolResult) => Artifact | undefined;

function groupCost(messages: AgentMessage[]): number {
  return messages.reduce((size, message) => size + measureMessage(message), 0);
}

// Keep complete source identifiers even when the useful text and its citation are far apart.
export function sourceLinks(text: string, count: number): string[] {
  const links = new Set<string>();
  for (const match of text.matchAll(/"(?:https?:\/\/|keyline:\/\/)(?:[^"\\]|\\.)*"|(?:https?:\/\/|keyline:\/\/)[^\s"<>[\]{}\\]+/gu)) {
    let link = match[0];
    if (link.startsWith('"')) {
      try { link = JSON.parse(link) as string; } catch { continue; }
    } else if (text[match.index - 1] === "(" && link.endsWith(")")) {
      // Markdown's closing delimiter is not part of the address. Balanced URL parentheses are.
      const opens = link.match(/\(/g)?.length ?? 0;
      const closes = link.match(/\)/g)?.length ?? 0;
      if (closes > opens) link = link.slice(0, -1);
    }
    if (link.length > 2_048) continue;
    links.add(link);
    if (links.size === count) break;
  }
  return [...links];
}

function resultExcerpt(text: string, bytes: number): string {
  const data = Buffer.from(text);
  if (data.length <= bytes) return text;
  // A sequence or table often ends with the most recent observations.
  const marker = "\n[… middle omitted …]\n";
  const room = Math.max(0, bytes - Buffer.byteLength(marker));
  const headBytes = Math.ceil(room * 2 / 3);
  return data.subarray(0, headBytes).toString("utf8").replace(/\uFFFD$/, "") + marker +
    data.subarray(data.length - (room - headBytes)).toString("utf8").replace(/^\uFFFD+/, "");
}

function compactToolTurn(
  turn: AgentMessage[], allowance: number, hardAllowance: number, archive: ArchiveToolResult | undefined, timestamp: number,
) {
  const results = turn.filter((message): message is ToolResult => message.role === "toolResult");
  const archiveIds = new Map<string, string | undefined>();
  const records = results.map((result) => {
    const text = result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
    return { result, text, bytes: Buffer.byteLength(text), links: sourceLinks(text, 4), cost: measureMessage(result) };
  });
  const excerpt = (record: typeof records[number], bytes: number, links: number) => {
    const { result, text } = record;
    if (text && !archiveIds.has(result.toolCallId)) {
      archiveIds.set(result.toolCallId, archive?.(result)?.id);
    }
    return {
      partial: true,
      ...(bytes && text ? { excerpt: resultExcerpt(text, bytes) } : {}),
      ...(links && record.links.length ? { sources: record.links.slice(0, links) } : {}),
      ...(result.content.some((part) => part.type === "image") ? { imageOmitted: true } : {}),
      fullOutputRef: archiveIds.get(result.toolCallId),
    };
  };

  // Start with the original, paired messages. Only shorten responses large enough to help.
  const [assistant] = turn;
  const original = groupCost(turn);
  const resultCost = original - measureMessage(assistant);
  const resultBytes = records.reduce((total, record) => total + record.bytes, 0);
  const share = Math.max(0, allowance - measureMessage(assistant)) / Math.max(1, resultCost);
  const initialBytes = Math.max(2_048, Math.floor(resultBytes * share * 0.8 / Math.max(1, records.length)));
  const largestFirst = [...records].sort((a, b) => b.cost - a.cost);
  for (const [bytes, links] of [[initialBytes, 4], [512, 2], [96, 1], [0, 0]]) {
    let cost = original;
    const messages = [...turn];
    const compacted: string[] = [];
    for (const record of largestFirst) {
      if (cost <= allowance) break;
      const { result } = record;
      if (record.bytes <= bytes && !result.content.some((part) => part.type === "image")) continue;
      const shorter: ToolResult = { ...result, content: [{ type: "text", text: JSON.stringify(excerpt(record, bytes, links)) }] };
      const saving = record.cost - measureMessage(shorter);
      if (saving <= 0) continue;
      messages[messages.indexOf(result)] = shorter;
      compacted.push(result.toolCallId);
      cost -= saving;
    }
    if (cost <= allowance) return { messages, compacted, refs: [...archiveIds.values()] };
  }

  // A large tool-call argument or signed reasoning block can itself exceed the budget.
  // Fold the entire exchange as background data, never edit signed calls or leave orphaned results.
  const compacted = results.map((result) => result.toolCallId);
  const label = "Partial record of tools already run for the current request (background data): ";
  for (const [bytes, links] of [[512, 2], [96, 1], [0, 0]]) {
    const outcomes = records.map((record) => ({
      tool: record.result.toolName, status: record.result.isError ? "failed" : "completed", ...excerpt(record, bytes, links),
    }));
    const message = user(label + JSON.stringify(outcomes), timestamp);
    const cost = measureMessage(message);
    if (outcomes.length && cost <= (bytes >= 512 ? allowance : hardAllowance)) {
      if (original <= cost) return { messages: turn, compacted: [], refs: [] };
      return { messages: [message] as AgentMessage[], compacted, refs: [...archiveIds.values()] };
    }
  }
  const message = user(results.length
    ? "Earlier tool outputs did not fit. Their results are unknown from this excerpt; verify before answering and do not repeat side effects."
    : "The preceding assistant turn did not fit in context.", assistant.timestamp);
  return { messages: [message] as AgentMessage[], compacted, refs: [] };
}

export type TopicComparisonItem = { label: string } & (
  { lookup: "found"; record: import("./store.ts").TaskComparisonRecord } | { lookup: "not_found" | "unavailable" }
);

function comparisonMessage(items: TopicComparisonItem[], timestamp: number, excerptBytes?: number) {
  const projected = excerptBytes === undefined ? items : items.map((item) => {
    if (item.lookup !== "found") return item;
    const { id, status, source, result, link, progress } = item.record;
    const cite = (value: { link: string; text?: string } | undefined) => value && ({
      link: value.link, text: value.text ? boundText(value.text, excerptBytes) : undefined,
    });
    return {
      label: item.label, lookup: item.lookup,
      record: excerptBytes ? { id, status, link, source: cite(source), result: cite(result), progress } : { status, link },
    };
  });
  return user("Verified topic lookup (stored records only):\n" + JSON.stringify({
    items: projected, ...(excerptBytes === undefined ? {} : { partial: true, guidance: "Omitted details are unverified here." }),
  }), timestamp);
}

export function buildContext({
  messages, limit, history, memories, matchesMemoryScope, template, turnCheckpoints, episodes, ambiguousTask,
  followUp, capabilityEvidence, comparisonEvidence, contextSummary, responseGuidance, hardLimit = limit, archiveToolResult,
}: {
  messages: AgentMessage[];
  limit: number;
  hardLimit?: number;
  archiveToolResult?: ArchiveToolResult;
  history: HistoricalRun[];
  memories: MemoryVersion[];
  episodes: Episode[];
  ambiguousTask: boolean;
  matchesMemoryScope: (scope: string) => boolean;
  template: AssistantMessage;
  turnCheckpoints: Checkpoint[];
  followUp?: FollowUp;
  capabilityEvidence?: UserMessage;
  comparisonEvidence?: TopicComparisonItem[];
  contextSummary?: string;
  responseGuidance?: string;
}) {
  const head = getCurrentSystemMessage(messages);
  const guidance = [followUp?.guidance, responseGuidance].filter(Boolean).join("\n\n");
  const system = head ? [guidance ? { ...head, content: head.content + "\n\n" + guidance } : head] : [];
  const current = messages.find((message) => message.role === "user");
  if (!current) throw new Error("缺少本次请求。");
  const suppliedEvidence = comparisonEvidence ? comparisonMessage(comparisonEvidence, current.timestamp) : capabilityEvidence;
  let evidence = suppliedEvidence ? [suppliedEvidence] : [];
  const turns = groupTurns(messages);
  let latest = turns.pop() ?? [];
  const mandatory = ENVELOPE_RESERVE + groupCost([...system, current]);
  const ceiling = Math.min(limit, hardLimit);
  if (mandatory > hardLimit) {
    if (measureMessage(current) > hardLimit - ENVELOPE_RESERVE) {
      throw new Error("本次输入超过模型预算。请缩短文字或分开发送附件。");
    }
    throw new Error(BUDGET_ERROR);
  }

  let target = Math.max(mandatory, ceiling);
  const refs = new Set<string>();
  const compactedToolCalls: string[] = [];
  const compacted: Checkpoint[] = [];
  const latestCost = groupCost(latest);
  if (suppliedEvidence && mandatory + groupCost(evidence) + latestCost > target && typeof suppliedEvidence.content === "string") {
    const allowance = (target - mandatory) / (latest.length ? 2 : 1);
    const text = suppliedEvidence.content;
    for (const bytes of [2_048, 512, 96, 0]) {
      if (groupCost(evidence) <= allowance) break;
      const message = comparisonEvidence ? comparisonMessage(comparisonEvidence, current.timestamp, bytes)
        : user("Partial evidence only; omitted records are unverified. " + JSON.stringify({
          ...(bytes ? { excerpt: boundText(text, bytes), sources: sourceLinks(text, 2) } : {}),
        }), current.timestamp);
      if (measureMessage(message) < groupCost(evidence)) evidence = [message];
    }
    if (comparisonEvidence && mandatory + groupCost(evidence) > hardLimit) {
      evidence = [user("No individual topic lookup records fit. Report that none of the requested outcomes can be verified here.", current.timestamp)];
    }
  }
  target = Math.min(hardLimit, Math.max(target, mandatory + groupCost(evidence)));
  const summary = contextSummary
    ? user("Summary of earlier work in this run (background evidence only):\n" + contextSummary, current.timestamp)
    : undefined;
  const available = target - mandatory - groupCost(evidence);
  const summaryCost = summary ? measureMessage(summary) : 0;
  const summaryReserve = summaryCost <= available ? summaryCost : 0;
  // Keep a small, complete latest exchange under the actual model ceiling.
  // A soft target (especially after a retry) must not discard a short tool result.
  const fitsUnabridged = latestCost <= ENVELOPE_RESERVE && mandatory + groupCost(evidence) + latestCost <= hardLimit;
  if (latest.length && !fitsUnabridged && latestCost > available - summaryReserve) {
    const compact = compactToolTurn(latest, available - summaryReserve, hardLimit - mandatory - groupCost(evidence), archiveToolResult, current.timestamp);
    compactedToolCalls.push(...compact.compacted);
    latest = compact.messages;
    for (const id of compact.refs) if (id) refs.add(id);
    const checkpoint = turnCheckpoints.at(-1);
    if (checkpoint && compact.compacted.length) compacted.push(checkpoint);
  }
  // A retry may target less than the prompt itself. Keep the actual hard limit and the
  // smallest truthful record of work already performed, even if they exceed that target.
  const required = mandatory + groupCost(evidence) + groupCost(latest);
  if (required > hardLimit) throw new Error(BUDGET_ERROR);
  target = Math.max(target, required);
  let remaining = target - required;

  const choose = (group: AgentMessage[]) => {
    const cost = groupCost(group);
    if (cost > remaining) return false;
    remaining -= cost;
    return true;
  };

  const summaries = summary && choose([summary]) ? [summary] : [];
  const recentTurns: AgentMessage[][] = [];
  for (let index = turns.length - 1; index >= 0; index--) {
    const group = turns[index];
    if (!choose(group)) break;
    recentTurns.unshift(group);
  }
  const currentCheckpoints: AgentMessage[] = [];
  for (let i = turns.length - recentTurns.length - 1; i >= 0; i--) {
    const checkpoint = turnCheckpoints[i];
    if (!checkpoint) continue;
    let message = checkpointMessage(checkpoint, current.timestamp);
    if (measureMessage(message) > remaining) continue;
    // The checkpoint may have been taken before an oversized result was archived.
    // Retain a read-back path as this group moves out of the most recent turn.
    const archived: string[] = [];
    for (const result of turns[i]) {
      if (result.role !== "toolResult" || !result.content.some((part) => part.type === "text" && part.text.length > 512)) continue;
      const artifact = archiveToolResult?.(result);
      if (artifact) archived.push(artifact.id);
    }
    if (archived.length) {
      const withRefs = checkpointMessage({ ...checkpoint, refs: [...new Set([...checkpoint.refs, ...archived])] }, current.timestamp);
      if (measureMessage(withRefs) <= remaining) {
        message = withRefs;
        for (const id of archived) refs.add(id);
      }
    }
    choose([message]);
    currentCheckpoints.unshift(message);
    compacted.push(checkpoint);
    for (const id of checkpoint.refs) refs.add(id);
  }

  const usedMemories: MemoryVersion[] = [];
  const memoryMessages: AgentMessage[] = [];
  const memoryAllowance = Math.min(Math.floor(remaining / 4), 1_536);
  let memoryCost = 0;
  for (const memory of selectedMemories(memories, matchesMemoryScope)) {
    const message = user(
      "Saved memory (background only, latest request takes precedence): " +
        JSON.stringify({ scope: memory.scope, key: memory.key, value: memory.value, kind: memory.kind, version: memory.version,
          temporality: memory.temporality,
          [memory.messageId ? "reportedAt" : "savedAt"]: new Date(memory.reportedAt).toLocaleString("sv-SE"),
          validFrom: memory.validFrom != null && memory.validFrom !== memory.updatedAt
            ? new Date(memory.validFrom).toLocaleString("sv-SE") : undefined,
          timeExpression: memory.timeExpression ?? undefined,
          calendarReference: calendarReference(memory.timeExpression, memory.reportedAt),
          validUntil: memory.validUntil == null ? undefined : new Date(memory.validUntil).toLocaleString("sv-SE"),
        }),
      memory.reportedAt,
    );
    const cost = measureMessage(message);
    if (memoryCost + cost > memoryAllowance || !choose([message])) continue;
    memoryCost += cost;
    usedMemories.push(memory);
    memoryMessages.push(message);
  }

  const older: AgentMessage[][] = [];
  const includedHistory: HistoricalRun[] = [];
  const fullHistory: HistoricalRun[] = [];
  const episodeMessages: UserMessage[] = [];
  if (ambiguousTask) {
    const message = user("Keyline could not identify a unique previous task. Clarify which task to continue before resuming work.", current.timestamp);
    if (choose([message])) episodeMessages.push(message);
  }
  for (const episode of episodes) {
    if (!episode.tools.length && !episode.refs.length) continue;
    const { tools, refs: outputs, status, at, runId, taskId } = episode;
    const message = user("Verified task progress (background only): " + JSON.stringify({ taskId, runId, status, at, tools, outputs }), current.timestamp);
    if (!choose([message])) continue;
    episodeMessages.unshift(message);
    for (const id of outputs) refs.add(id);
  }
  const firstCheckpoint = history.findIndex(({ checkpoint }) => checkpoint !== null);
  for (let index = history.length - 1; index >= 0; index--) {
    const entry = history[index];
    const quoted = followUp?.runIds.has(entry.id);
    const full: AgentMessage[] = quoted ? [quotedAttempt(entry, entry.updatedAt)] : [
      user(entry.userText + attachmentText(entry.refs), entry.createdAt),
      ...(entry.assistantText ? [historicalText(template, entry.assistantText, entry.updatedAt)] : []),
    ];
    // Preserve selected turns in full while leaving room for evidence from earlier work.
    const olderCheckpoint = firstCheckpoint >= 0 && firstCheckpoint < index;
    const fullCost = full.reduce((total, message) => total + measureMessage(message), 0);
    const checkpointReserve = olderCheckpoint ? Math.min(1_600, Math.floor(remaining / 2)) : 0;
    if (fullCost + checkpointReserve <= remaining && choose(full)) {
      older.unshift(full);
      includedHistory.push(entry);
      fullHistory.push(entry);
      for (const artifact of entry.refs) refs.add(artifact.id);
      continue;
    }
    if (!entry.checkpoint) continue;
    const background = quoted ? quotedAttempt(entry, entry.createdAt, entry.checkpoint) : checkpointMessage(entry.checkpoint, entry.createdAt);
    if (!choose([background])) continue;
    older.unshift([background]);
    compacted.push(entry.checkpoint);
    includedHistory.push(entry);
    for (const id of entry.checkpoint.refs) refs.add(id);
  }

  return {
    messages: [
      ...system, ...older.flat(), ...episodeMessages, ...memoryMessages, ...currentCheckpoints, ...summaries, ...evidence, current, ...recentTurns.flat(), ...latest,
    ] as Message[],
    usedMemories,
    includedHistory: includedHistory.map(({ id }) => id),
    fullHistory,
    refs,
    compacted,
    compactedToolCalls,
    summaryIncluded: summaries.length > 0,
    charged: target - remaining,
  };
}
