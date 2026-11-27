import { boundText } from "./protocol.ts";
import type { AgentStore } from "./store.ts";

export type HistoryPage = ReturnType<AgentStore["searchHistoryPage"]>;

// Only links issued for the source messages in this lookup can support a history recap.
export function verifiedHistoryAnswer(text: string, pages: HistoryPage[], chinese: boolean): string {
  const sources = new Map<string, string>();
  for (const turn of pages.flatMap((page) => page.turns)) {
    if (turn.userMessageId) sources.set(turn.userMessageId, turn.request || turn.refs.map(({ name }) => name).join(", "));
    if (turn.replyMessageId) sources.set(turn.replyMessageId, turn.reply ?? "");
  }
  const links = text.matchAll(/keyline:\/\/message\/([a-z0-9-]+)/gi);
  for (const [, id] of links) {
    if (sources.has(id.toLowerCase())) continue;
    // A bad citation may support an invented question. Render the actual excerpts in
    // this case, so a plausible link or label cannot turn that question into history.
    const excerpts = new Set<string>();
    const items = [];
    const last = pages.at(-1);
    const recheck = last?.continuation === "rechecked" && last.totalMatches !== undefined;
    const lastIds = recheck && new Set(last.turns.flatMap((t) => [t.userMessageId, t.replyMessageId]));
    for (const [sourceId, source] of sources) {
      if (lastIds && !lastIds.has(sourceId)) continue;
      const excerpt = boundText(source.replace(/\s+/gu, " ").trim(), 180);
      if (!excerpt || excerpts.has(excerpt)) continue;
      excerpts.add(excerpt);
      const label = excerpt.replace(/[\\\x60*_#[\]()<>|~]/gu, "\\$&");
      items.push(`- [${label}](keyline://message/${sourceId})`);
      if (items.length === 8) break;
    }
    if (!items.length) return chinese ? "这次查询没有可引用的新消息。" : "This lookup returned no additional messages to cite.";
    const heading = recheck
      ? (chinese ? `已查完这个范围内的 ${last.totalMatches} 轮对话。这是最后一页复核到的原消息。`
        : `All ${last.totalMatches} matching turns have been checked. These originals are from the last page.`)
      : (chinese ? "这次查到的原消息包括" : "Original messages from this lookup include");
    return heading + "\n\n" + items.join("\n");
  }
  return text;
}
