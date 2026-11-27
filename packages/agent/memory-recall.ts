import { describeMemoryScope, normalizeMemoryName } from "./memory-scope.ts";
import type { MemoryVersion } from "./memory.ts";

const words = new Intl.Segmenter("zh", { granularity: "word" });
const commonWords = new Set("我 你 的 了 帮我 一下 我的 最近 之前 什么 怎么 哪些 一个 可以 请问 现在 the and have with what when where about please this that you your".split(" "));

// Older clients stored a chosen name as a preference with a free-form key.
// A name is useful when discussing identity; a direction to use it in every reply
// is a standing style instruction, even if the two records have the same key.
function isContextualName(row: MemoryVersion) {
  const key = normalizeMemoryName(row.key).replace(/[_-]+/g, " ");
  const nameKey = /^(?:(?:the|my|your|user|assistant|agent|bot|ai|preferred|display|custom|chosen)(?:'s)?\s+)*(?:nickname|name|alias)$|^(?:(?:用户|助手|助理|智能体|我的|你的|偏好|自定义)的?)*(?:昵称|名字|姓名|称呼|别名|称谓)$/iu;
  if (!nameKey.test(key)) return false;
  const instruction = row.value + " " + (row.quote ?? "");
  return !/(?:每(?:次|条|个|一条)|(?:所有|每一|每份))\s*(?:回复|回答|回应|消息|答复)|(?:一律|总是|始终|务必)(?:称呼|叫我|署名|落款)|\b(?:every|each|all) (?:reply|response|answer|message)s?\b|\balways (?:address|call|sign|greet)\b/iu.test(instruction);
}

function asksAboutName(query: string) {
  // A change to "the nickname" also covers follow-ups without a named owner.
  if (/^(?:(?:以后|现在|请|把|忘记|记住|之前的)\s*)*(?:名字|称呼|昵称|别名|姓名)(?:[？?。！!]?|(?:改成|改为|换成).*)$|^(?:name|nickname|alias)$/iu.test(query)) return true;
  const chinese = /(?:你|我|助手|用户)(?:的(?:名字|昵称|称呼|姓名)|(?:现在)?叫(?:什么|啥)|是谁)|(?:怎么|如何)称呼[你我]|给(?:你|助手|我)(?:起|取|换)(?:的|了一?个|一?个)?新?(?:名字?|昵称)/u;
  const english = /\b(?:(?:your|my|assistant's|user's) (?:preferred )?(?:name|nickname|alias)|who (?:are you|am i)|(?:call|address|rename) (?:you|me)|what (?:are you|am i) called)\b/iu;
  return chinese.test(query) || english.test(query);
}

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
    if (isContextualName(row)) {
      const name = normalizeMemoryName(row.value);
      const mentionsName = asksAboutName(phrase) || text.includes(phrase) || phrase.includes(name);
      return { row, score: mentionsName ? 4 : 0 };
    }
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

  const ambient = applicable.filter((row) => !isContextualName(row));
  const relevant = query.trim() ? matchingMemories(applicable, query) : [];
  const defaults = ambient.filter((m) => m.temporality !== "recent" &&
    (m.kind === "preference" || m.kind === "rule" || m.kind === "constraint"));
  // Reserve early places for both the user's current subject and standing instructions.
  const ordered = new Set<MemoryVersion>();
  for (let i = 0; i < Math.max(relevant.length, defaults.length); i++) {
    if (relevant[i]) ordered.add(relevant[i]);
    if (defaults[i]) ordered.add(defaults[i]);
  }
  for (const row of ambient) {
    if (row.temporality !== "recent" || describeMemoryScope(row.scope).priority > 0) ordered.add(row);
  }
  return [...ordered];
}
