import { describeMemoryScope, normalizeMemoryName } from "./memory-scope.ts";
import type { MemoryVersion } from "./memory.ts";

const words = new Intl.Segmenter("zh", { granularity: "word" });
const commonWords = new Set("我 你 的 了 帮我 一下 我的 最近 之前 什么 怎么 哪些 一个 可以 请问 现在 the and have with what when where about please this that you your".split(" "));

function searchWords(text: string) {
  const tokens = new Set<string>();
  for (const { segment, isWordLike } of words.segment(text)) {
    if (isWordLike && (segment.length > 1 || /\d/.test(segment)) && !commonWords.has(segment)) tokens.add(segment);
  }
  return tokens;
}

// The same textual evidence ranks explicit lookups and automatic recall. Never score private
// records outside the caller's scope. An empty query means browse in source-time order.
export function matchingMemories(records: MemoryVersion[], query: string) {
  if (!records.length) return [];
  const phrase = normalizeMemoryName(query);
  const terms = searchWords(phrase);
  return records.map((row) => {
    if (!phrase) return { row, score: 1 };
    const text = normalizeMemoryName(row.key.replaceAll("_", " ") + " " + row.value);
    const tokens = searchWords(text);
    const exact = text.includes(phrase) ? 4 : 0;
    let score = exact;
    for (const term of terms) {
      if (tokens.has(term) || (/\p{Script=Han}/u.test(term) && text.includes(term))) score++;
    }
    return { row, score };
  }).filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || b.row.reportedAt - a.row.reportedAt || b.row.version - a.row.version)
    .map(({ row }) => row);
}

export function recallCandidates(records: MemoryVersion[], query: string, matchesScope: (scope: string) => boolean) {
  const scoped = records.filter(({ scope }) => matchesScope(scope))
    .sort((a, b) => describeMemoryScope(b.scope).priority - describeMemoryScope(a.scope).priority);
  const priorities = new Map<string, number>();
  const applicable = scoped.filter(({ scope, key }) => {
    const name = normalizeMemoryName(key);
    const priority = describeMemoryScope(scope).priority;
    if ((priorities.get(name) ?? -1) > priority) return false;
    priorities.set(name, priority);
    return true;
  });

  const relevant = query.trim() ? matchingMemories(applicable, query) : [];
  const defaults = applicable.filter((m) => m.temporality !== "recent" &&
    (m.kind === "preference" || m.kind === "rule" || m.kind === "constraint"));
  // Reserve early places for both the user's current subject and standing instructions.
  const ordered = new Set<MemoryVersion>();
  for (let i = 0; i < Math.max(relevant.length, defaults.length); i++) {
    if (relevant[i]) ordered.add(relevant[i]);
    if (defaults[i]) ordered.add(defaults[i]);
  }
  for (const row of applicable) {
    if (row.temporality !== "recent" || describeMemoryScope(row.scope).priority > 0) ordered.add(row);
  }
  return [...ordered];
}
