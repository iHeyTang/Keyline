import type { ConversationMessage, ExternalChannelLink, Run, Snapshot } from "../../packages/agent/protocol.ts";
import { parseUserBubbleContent } from "../shared/composer-syntax.ts";
import { resolveExternalMessageDisplay } from "../shared/external-message-origin.ts";
import { stripLegacyAttachmentDisplayText } from "../shared/matter-queue-dock.ts";
import { tr } from "../shared/i18n.ts";

export interface NavigationTurn {
  id: string;
  prompt: string;
  reply?: string;
  at: number;
}

export type ChatPage = Pick<Snapshot, "channelId" | "runs" | "messages" | "hasEarlier" | "tasks" | "historyLimited">;

// Older pages are local to the reader. Only retain a contiguous prefix of the
// same conversation, and always prefer the live page after a rewind or refresh.
export function withChatHistory(live: ChatPage, history?: ChatPage): ChatPage {
  if (!history || !live.hasEarlier || !live.channelId || history.channelId !== live.channelId
    || Boolean(history.historyLimited) !== Boolean(live.historyLimited)) return live;
  const boundary = history.runs.findIndex((run) => run.id === live.runs[0]?.id);
  if (boundary <= 0) return live;
  const prefix = history.runs.slice(0, boundary);
  const ids = new Set(prefix.map((run) => run.id));
  const tasks = new Map([...(history.tasks ?? []), ...(live.tasks ?? [])].map((task) => [task.id, task]));
  return {
    channelId: live.channelId,
    runs: [...prefix, ...live.runs],
    messages: [...history.messages.filter((msg) => ids.has(msg.runId)), ...live.messages],
    hasEarlier: history.hasEarlier,
    ...(tasks.size ? { tasks: [...tasks.values()] } : {}),
    ...(live.historyLimited || history.historyLimited ? { historyLimited: true } : {}),
  };
}

export function chatNavigationTurns(
  runs: readonly Run[],
  messagesByRun: ReadonlyMap<string, readonly ConversationMessage[]>,
  link?: ExternalChannelLink,
): NavigationTurn[] {
  const turns: NavigationTurn[] = [];
  for (const run of runs) {
    const messages = messagesByRun.get(run.id);
    const user = messages?.find((msg) => msg.role === "user");
    if (!user || !messages) continue;

    const body = resolveExternalMessageDisplay(user, link).bodyText;
    const prompt = stripLegacyAttachmentDisplayText(body, Boolean(user.attachments?.length)).trim()
      || user.attachments?.map((file) => file.name).join(", ")
      || tr("用户消息", "User message");
    const answer = messages.filter((msg) => msg.role === "assistant" && (msg.text.trim() || msg.attachments?.length)).at(-1);
    const reply = answer?.text.trim() || answer?.attachments?.map((file) => file.name).join(", ")
      || (run.status === "running" ? tr("正在回复…", "Replying…") : undefined);
    turns.push({ id: run.id, prompt, reply, at: user.createdAt });
  }
  return turns;
}

export function previewPrompt(text: string): string {
  const { body, directives } = parseUserBubbleContent(text);
  return previewText(body) || directives.map((d) => d.label).join(", ") || tr("用户消息", "User message");
}

// Keep the preview plain text, even for rich replies containing large code blocks.
export function previewText(text: string): string {
  return text.slice(0, 1200)
    .replace(/```[\s\S]*?(?:```|$)/g, tr(" [代码] ", " [Code] "))
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/^(?:#{1,6}|>|[-*+])\s+/gm, "")
    .replace(/\*\*|~~|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Search just the outer turn boxes. Reading descendants of historical chat
// rows would force layout of skipped content-visibility: auto subtrees.
export function currentTurnIndex(count: number, topAt: (index: number) => number, readingLine: number): number {
  let start = 0;
  let end = count;
  while (start + 1 < end) {
    const mid = (start + end) >>> 1;
    if (topAt(mid) <= readingLine) start = mid;
    else end = mid;
  }
  return start;
}
