import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, type AssistantMessage, type Message, type Model, type Api, type UserMessage } from "@earendil-works/pi-ai";
import type { FollowUp } from "./follow-up.ts";
import { boundText, type Artifact, type Checkpoint } from "./protocol.ts";
import type { HistoricalRun } from "./store.ts";
import type { Episode, MemoryVersion } from "./memory.ts";
import { describeMemoryScope, normalizeMemoryName } from "./memory-scope.ts";

const MAX_INPUT = 32_000;
const IMAGE_COST = 8_192;
const ENVELOPE_RESERVE = 1_024;
const BUDGET_ERROR = "本轮所需的上下文超过模型预算。";

export function tokenLimit(model: Model<Api>) {
  const output = Math.min(model.maxTokens, 4_096, Math.floor(model.contextWindow / 4));
  return { input: Math.min(MAX_INPUT, model.contextWindow - output), output };
}

// Each UTF-8 byte is charged as a token. Image data is constrained before entry and charged separately.
function measure(value: unknown): number {
  const encoded = JSON.stringify(value, function (
    this: { type?: string; media_type?: string; mimeType?: string }, key, item: unknown,
  ) {
    if (typeof item !== "string") return item;
    const dataUrl = key === "url" || key === "image_url";
    const encodedImage = key === "data" &&
      (this.media_type?.startsWith("image/") || this.mimeType?.startsWith("image/"));
    if (dataUrl && item.startsWith("data:image/") || encodedImage) return " ".repeat(IMAGE_COST);
    return item;
  });
  return Buffer.byteLength(encoded ?? "", "utf8");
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

function groupTurns(messages: AgentMessage[]) {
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

export function buildContext({
  messages, limit, history, memories, matchesMemoryScope, template, turnCheckpoints, episodes, ambiguousTask,
  followUp, capabilityEvidence, responseGuidance,
}: {
  messages: AgentMessage[];
  limit: number;
  history: HistoricalRun[];
  memories: MemoryVersion[];
  episodes: Episode[];
  ambiguousTask: boolean;
  matchesMemoryScope: (scope: string) => boolean;
  template: AssistantMessage;
  turnCheckpoints: Checkpoint[];
  followUp?: FollowUp;
  capabilityEvidence?: UserMessage;
  responseGuidance?: string;
}) {
  const head = getCurrentSystemMessage(messages);
  const guidance = [followUp?.guidance, responseGuidance].filter(Boolean).join("\n\n");
  const system = head ? [guidance ? { ...head, content: head.content + "\n\n" + guidance } : head] : [];
  const current = messages.find((message) => message.role === "user");
  if (!current) throw new Error("缺少本次请求。");
  const evidence = capabilityEvidence ? [capabilityEvidence] : [];
  const turns = groupTurns(messages);
  const latest = turns.pop() ?? [];
  let remaining = limit - ENVELOPE_RESERVE - [...system, ...evidence, current, ...latest]
    .reduce((size, message) => size + measureMessage(message), 0);
  if (remaining < 0) {
    if (measureMessage(current) > limit - ENVELOPE_RESERVE) {
      throw new Error("本次输入超过模型预算。请缩短文字或分开发送附件。");
    }
    if (latest.length) throw new Error("工具返回的内容超出了本轮剩余的模型预算，无法继续处理。");
    throw new Error(BUDGET_ERROR);
  }

  const choose = (group: AgentMessage[]) => {
    const cost = group.reduce((size, message) => size + measureMessage(message), 0);
    if (cost > remaining) return false;
    remaining -= cost;
    return true;
  };

  const recentTurns: AgentMessage[][] = [];
  for (let index = turns.length - 1; index >= 0; index--) {
    const group = turns[index];
    if (!choose(group)) break;
    recentTurns.unshift(group);
  }
  const compacted: Checkpoint[] = [];
  const currentCheckpoints: AgentMessage[] = [];
  for (const checkpoint of turnCheckpoints.slice(0, turns.length - recentTurns.length).reverse()) {
    const message = checkpointMessage(checkpoint, current.timestamp);
    if (!choose([message])) continue;
    currentCheckpoints.unshift(message);
    compacted.push(checkpoint);
  }

  const usedMemories: MemoryVersion[] = [];
  const memoryMessages: AgentMessage[] = [];
  const memoryAllowance = Math.min(Math.floor(remaining / 4), 1_536);
  let memoryCost = 0;
  for (const memory of selectedMemories(memories, matchesMemoryScope)) {
    const message = user(
      "Saved memory (background only, latest request takes precedence): " +
        JSON.stringify({ scope: memory.scope, key: memory.key, value: memory.value, kind: memory.kind, version: memory.version }),
      current.timestamp,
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
  const refs = new Set<string>();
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
    // Keep immediate turns intact. Prefer checkpoint coverage for older requests.
    const olderCheckpoint = firstCheckpoint >= 0 && firstCheckpoint < index;
    const fullCost = full.reduce((total, message) => total + measureMessage(message), 0);
    const checkpointReserve = olderCheckpoint ? Math.min(1_600, Math.floor(remaining / 2)) : 0;
    if (history.length - index <= 3 && fullCost + checkpointReserve <= remaining && choose(full)) {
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
      ...system, ...older.flat(), ...episodeMessages, ...memoryMessages, ...currentCheckpoints, ...evidence, current, ...recentTurns.flat(), ...latest,
    ] as Message[],
    usedMemories,
    includedHistory: includedHistory.map(({ id }) => id),
    fullHistory,
    refs,
    compacted,
    charged: limit - remaining,
  };
}
