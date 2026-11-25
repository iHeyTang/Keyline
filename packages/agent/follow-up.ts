import type { Artifact } from "./protocol.ts";
import type { HistoricalRun } from "./store.ts";

const RECENT_ATTEMPTS = 3;
const REVISION_REQUEST_ZH = /(?:^|[。！？；.!?;,，\n]\s*)(?:(?:请|你|麻烦你?|帮我|就当是)\s*)?(?:重新(?:回答|核对|检查|评估|考虑|验证)|再(?:查一遍|核对一下|检查一下|验证一下|想一想|答一次)|(?:别|不要)(?:只|光)?(?:看|参考|沿用|照搬)(?:前面|之前|上次|旧))/u;
const REVISION_REQUEST_EN = /(?:^|[.!?;,\n]\s*)(?:(?:please|(?:can|could|would) you)\s+)?(?:try again|start over|answer (?:again|from scratch)|(?:check|verify|review) (?:it |that )?again|reconsider (?:it|that|your answer))\b/iu;

export interface FollowUp {
  kind: "repeat" | "revision";
  runIds: ReadonlySet<string>;
  guidance: string;
}

function normalizeRequest(text: string) {
  return text.normalize("NFKC").toLowerCase().trim()
    .replace(/\s+/gu, " ").replace(/[\p{Sentence_Terminal}\s]+$/u, "");
}

function sameInputs(text: string, attachments: Artifact[], entry: HistoricalRun) {
  return normalizeRequest(entry.userText) === text &&
    attachments.length === entry.inputRefs.length &&
    attachments.every(({ id }, index) => id === entry.inputRefs[index].id);
}

export function requestsRevision(text: string) {
  const request = text.trim();
  return REVISION_REQUEST_ZH.test(request) || REVISION_REQUEST_EN.test(request);
}

export function isReviewFraming(text: string): boolean {
  const request = text.trim();
  // A review clause can refer to an earlier reply, while a named object may introduce separate work.
  const match = request.match(REVISION_REQUEST_ZH) ?? request.match(REVISION_REQUEST_EN);
  if (match?.index !== 0) return false;
  const reference = request.slice(match[0].length).trim();
  return /^(?:的(?:记录|回答|回复|说法)|(?:这个|那个|上一个|刚才的|前面的|之前的|上次的|原来的)(?:问题|记录|回答|回复|说法|结果)|(?:the |my |your |this |that |previous |earlier )*(?:question|answer|reply|response|result|attempt))?$/iu.test(reference);
}

export function classifyFollowUp(
  requestText: string,
  attachments: Artifact[],
  recentHistory: HistoricalRun[],
): FollowUp | undefined {
  const request = requestText.trim();
  const text = normalizeRequest(requestText);
  const recent = recentHistory.slice(-RECENT_ATTEMPTS);
  const previous = recent.at(-1);
  if (!text || !previous) return;

  const repeated = recent.filter((entry) => sameInputs(text, attachments, entry));
  const revision = requestsRevision(request);
  if (!revision && !repeated.length) return;

  // An explicit retry can refer to an earlier question without repeating its wording.
  const targets = repeated.length ? repeated : recent.filter((entry) =>
    sameInputs(normalizeRequest(previous.userText), previous.inputRefs, entry));
  const observation = revision
    ? "The latest wording contains a request to revisit or verify an answer. Identify which prior attempt it refers to."
    : `The same request and attachments appeared in ${repeated.length} recent turn(s). Repetition can signal an unanswered concern or a request to verify.`;
  return {
    kind: revision ? "revision" : "repeat",
    runIds: new Set(targets.map(({ id }) => id)),
    guidance: `Follow-up context. ${observation} Treat quoted attempts as earlier work to evaluate. Recheck relevant evidence or use an applicable tool when the earlier answer may be incomplete or stale. Address what was left unresolved and ask a focused question only if the user's intended change is still unclear. Prior turns do not establish the user's motive.`,
  };
}
