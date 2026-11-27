import { buildContext, estimateContextTokens, groupTurns } from "./context.ts";
import type { SummaryRecord } from "./context-summary.ts";
import type { ContextSummary } from "./store.ts";
import {
  BACKGROUND_TASK_LOOKUP, HISTORY_SEARCH, MEMORY_MANAGE, MEMORY_READ, MEMORY_SEARCH, REFERENCE_READ,
  TOOL_CATALOG, WEB_READ, WEB_SEARCH_TOOL_NAME, canonicalToolName,
} from "./tool-names.ts";

export type ContextInput = Parameters<typeof buildContext>[0];
export interface ContextRollup extends ContextSummary {
  // Tool call IDs are scoped to the currently executing run and are not persisted across runs.
  coveredTools?: string[];
}

const scopedTools = new Set([MEMORY_READ, MEMORY_SEARCH, MEMORY_MANAGE, HISTORY_SEARCH, REFERENCE_READ, BACKGROUND_TASK_LOOKUP]);

export function rollupRecords(input: ContextInput, previous?: ContextRollup): SummaryRecord[] {
  const records: SummaryRecord[] = [];
  if (previous?.text) records.push({ source: "previous-summary", text: previous.text });
  // Aim to reclaim about 40% of the current target before touching newer work.
  const desiredTokens = Math.max(1, Math.ceil(input.limit * 0.4));
  let selectedTokens = 0;
  const coveredRuns = new Set(previous?.coveredRuns);
  const coveredTools = new Set(previous?.coveredTools);
  for (const entry of input.history) {
    if (coveredRuns.has(entry.id) || !entry.memoryScopes.every(input.matchesMemoryScope)) continue;
    const text = JSON.stringify({
      status: entry.status,
      request: { text: entry.userText, link: `keyline://message/${entry.userId}` },
      ...(entry.assistantText ? { reply: { text: entry.assistantText, link: `keyline://message/${entry.assistantId}` } } : {}),
      refs: entry.refs.map(({ id, name, mimeType, size }) => ({ id, name, mimeType, size })),
    });
    records.push({ source: "run:" + entry.id, text, status: entry.status });
    selectedTokens += estimateContextTokens(text);
    if (selectedTokens >= desiredTokens) return records;
  }
  for (const [assistant, ...results] of groupTurns(input.messages)) {
    // A skill may be disabled or replaced between two requests in this run.
    const skillCalls = new Set(assistant.role === "assistant" ? assistant.content.flatMap((part) =>
      part.type === "toolCall" && canonicalToolName(part.name) === TOOL_CATALOG &&
      part.arguments.scope === "skills" ? [part.id] : []) : []);
    for (const result of results) {
      if (result.role !== "toolResult" || coveredTools.has(result.toolCallId)) continue;
      const name = canonicalToolName(result.toolName);
      if (scopedTools.has(name) || skillCalls.has(result.toolCallId) || result.content.some((part) => part.type !== "text")) continue;
      const output = result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
      if (!output.trim()) continue;
      const archive = name === WEB_READ || name === WEB_SEARCH_TOOL_NAME ? input.archiveToolResult?.(result) : undefined;
      const status = result.isError ? "failed" : "completed";
      const text = JSON.stringify({ tool: name, status, output, fullOutputRef: archive?.id });
      records.push({ source: "tool:" + result.toolCallId, status, text, ...(archive ? { fullOutputRef: archive.id } : {}) });
      selectedTokens += estimateContextTokens(text);
    }
    if (selectedTokens >= desiredTokens) break;
  }
  return records;
}

export function applyRollup(input: ContextInput, rollup: ContextRollup): ContextInput {
  if (!rollup.text.trim()) return input;
  const coveredRuns = new Set(rollup.coveredRuns);
  const coveredTools = new Set(rollup.coveredTools);
  const groups = groupTurns(input.messages);
  const omit = new Set<number>();
  const heads = new Set<ContextInput["messages"][number]>();
  for (const [index, [assistant, ...results]] of groups.slice(0, -1).entries()) {
    if (!results.length || !results.every((result) =>
      result.role === "toolResult" && !scopedTools.has(canonicalToolName(result.toolName)) && coveredTools.has(result.toolCallId))) continue;
    omit.add(index);
    heads.add(assistant);
  }
  // System updates can occur between calls. Preserve them at their original positions.
  let skip = false;
  return {
    ...input, contextSummary: rollup.text,
    history: input.history.filter((entry) => !coveredRuns.has(entry.id)),
    messages: input.messages.filter((message) => {
      if (message.role === "assistant") skip = heads.has(message);
      return (message.role !== "assistant" && message.role !== "toolResult") || !skip;
    }),
    turnCheckpoints: input.turnCheckpoints.filter((_, index) => !omit.has(index)),
  };
}
