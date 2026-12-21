import { detectProactive } from "./proactive-detect.ts";
import { actionFor, describe, domainFor, normalize } from "./proactive-detect-work.ts";
import { day, opaque } from "./proactive-policy.ts";
import { hasRule, keyText, rulesFrom, subjectFor, usefulTurn, type ChangeRule } from "./proactive-refine-rules.ts";
import type { ProactiveInput, ProactiveResource, ProactiveSample, ProactiveSuggestion } from "./proactive-types.ts";

type Target = ProactiveResource;
type Observation = {
  sample: ProactiveSample;
  target: Target;
  subject?: string;
  rules: ChangeRule[];
};

const crossProject = /所有项目|各个项目|每个项目|跨项目|全局(?:适用|都|规则)|\b(?:all projects|across projects|in every project)\b/i;
const scoped = /本项目|本次项目|这个项目|当前项目|只在项目|仅在项目|\b(?:this project|current project|for this client)\b/i;
const label = (item: Target) => normalize(item.title + " " + (item.description ?? "").slice(0, 220));
const same = (a: Target, b: Target) => a.id === b.id && a.kind === b.kind;

function byScope(items: Target[], projectId?: string) {
  const local = projectId && items.filter(r => r.projectId === projectId);
  return local && local.length ? local : items;
}

// Same subject alone is weak evidence. Booking a meeting room and preparing
// the minutes are different jobs, even for the same partner and project.
const workProducts = [
  /会议(?:记录|纪要|整理)|纪要|待办(?:事项)?|行动项|\b(?:minutes|meeting notes|action items?)\b/i,
  /(?:设计|品牌|视觉|文案|输出|排版)(?:规范|要求|标准)|\b(?:style guide|guidelines)\b/i,
];

function isRelatedShortcut(item: Target, sample: ProactiveSample, subject: string | undefined) {
  if (!subject || (item.agentId && item.agentId !== sample.agentId)) return false;
  const topic = subjectFor(label(item));
  if (topic !== subject && !(topic === "meeting" && subject === "actions")) return false;
  const request = (sample.context ?? "") + " " + sample.text;
  const words = label(item);
  if (workProducts[0].test(words) && (subject === "actions" || workProducts[0].test(request))) return true;
  if (workProducts[1].test(words) && item.projectId && item.projectId === sample.projectId) return true;
  const action = actionFor(request);
  return !!action && actionFor(words)?.[0] === action[0];
}

function editableHere(item: Target, s: ProactiveSample) {
  if (item.enabled === false || item.editable === false || (item.input == null && item.editable !== true)) return false;
  if (item.kind === "shortcut" && item.agentId && item.agentId !== s.agentId) return false;
  if (item.projectId) return item.projectId === s.projectId && !crossProject.test(s.text);
  if (scoped.test(s.text)) return false;
  return !s.projectId || crossProject.test(s.text);
}

// A real invocation or unambiguous /name wins. Never fall through to changing
// the partner when a shortcut is missing, ambiguous, read-only or out of scope.
function observation(sample: ProactiveSample, available: Target[]): Observation | undefined {
  if (!usefulTurn(sample) || sample.toolId) return;
  let text = normalize(sample.text);
  const ref = text.match(/^([/@])([^\s,:。/]+)[\s,:。]+/);
  if (ref) text = text.slice(ref[0].length);
  const rules = rulesFrom(text, !!sample.correction);
  if (!rules.length) return;
  const subject = subjectFor(sample.context ?? "") ?? subjectFor(text);
  let matches: Target[];
  if (ref) {
    const token = ref[2].toLowerCase();
    matches = available.filter(item => ref[1] === "@" ? item.kind === "partner" && item.title.toLowerCase() === token
      : item.kind === "shortcut" && (item.slug?.toLowerCase() === token || item.title.toLowerCase() === token));
    if (sample.shortcutId) matches = matches.filter(item => item.kind === "shortcut" && item.id === sample.shortcutId);
  } else if (sample.shortcutId) {
    matches = available.filter(item => item.kind === "shortcut" && item.id === sample.shortcutId);
  } else {
    const shortcuts = available.filter(r => r.kind === "shortcut");
    const named = shortcuts.filter(r => r.title.length >= 2 && text.toLowerCase().includes(r.title.toLowerCase()));
    const linked = named.length ? named : shortcuts.filter(item => isRelatedShortcut(item, sample, subject));
    matches = linked.length ? linked : available.filter(item => item.kind === "partner" && item.id === sample.agentId);
  }
  const scopedMatches = crossProject.test(sample.text) ? matches.filter(item => !item.projectId) : byScope(matches, sample.projectId);
  if (scopedMatches.length !== 1) return;
  const target = scopedMatches[0];
  if (target.kind === "partner") {
    if (target.id !== sample.agentId) return;
    const specialty = subjectFor(label(target));
    if (specialty && subject && subject !== specialty && !ref && !sample.correction) return;
  }
  if (!editableHere(target, sample)) return;
  return { sample, target, subject, rules };
}

function taskKey(s: ProactiveSample) {
  if (s.taskId) return "task:" + s.taskId;
  // Several unbound messages in a single conversation aren't independent tasks.
  const chat = s.conversationId ?? s.channelId;
  return chat ? "chat:" + chat + ":" + new Date(s.at).toDateString() : "event:" + s.id;
}

function revision(input: ProactiveInput, current: Observation, available: Target[]) {
  const { sample, target } = current;
  const previous = input.history.filter(h => h.id !== sample.id && h.projectId === sample.projectId
      && h.at <= sample.at && h.at > sample.at - 45 * day)
    .sort((a, b) => b.at - a.at).slice(0, 128);
  const observations = [current];
  for (const h of previous) {
    const past = observation(h, available);
    if (!past || !same(past.target, target)) continue;
    if (target.kind === "partner" && past.subject !== current.subject) continue;
    observations.push(past);
  }

  // Track the exact instructions per task. Retries, repeated edits of one
  // document and superseded choices must not accumulate toward the threshold.
  const slots = new Map<string, string | null>();
  const entries = new Map<string, { rule: ChangeRule; proof: Map<string, string> }>();
  for (const item of observations) {
    for (const rule of item.rules) {
      if (rule.slot && slots.has(rule.slot) && slots.get(rule.slot) !== rule.key) {
        // A newer different setting invalidates any still older supporting turns.
        slots.set(rule.slot, null);
        continue;
      }
      if (rule.slot) slots.set(rule.slot, rule.key);
      let entry = entries.get(rule.key);
      if (!entry) {
        if (entries.size >= 12 || hasRule(target.input ?? "", rule)) continue;
        entry = { rule, proof: new Map() };
        entries.set(rule.key, entry);
      }
      const task = taskKey(item.sample);
      if (!entry.proof.has(task)) entry.proof.set(task, item.sample.id);
    }
  }
  const candidates = [...entries.values()];
  const tasks = new Set(candidates.flatMap(item => [...item.proof.keys()]));
  const series = candidates.length >= 3 && tasks.size >= 3 && (current.subject || target.kind === "shortcut");
  const currentKeys = new Set(current.rules.map(r => r.key));
  const selected = candidates.filter(({ rule, proof }) =>
    series || proof.size >= 2 || (currentKeys.has(rule.key) && rule.explicit)).slice(0, 6);
  if (!selected.some(item => currentKeys.has(item.rule.key))) return;
  const evidence = new Set([sample.id, ...selected.flatMap(item => [...item.proof.values()])]);
  const en = input.locale?.startsWith("en");
  const explicit = selected.some(item => currentKeys.has(item.rule.key) && item.rule.explicit);
  const reason = explicit
    ? (en ? "You asked to keep this requirement for future work. Review it before updating." : "你提到以后也这样做，可以先核对改动再更新。")
    : (en ? "You made similar corrections in different tasks. Compare the old and new results before updating."
      : "你在不同任务中补充过类似要求，可以对比新旧效果再决定。");
  return {
    kind: target.kind, intent: "revise", existingId: target.id,
    key: "revise:" + opaque(target.kind, target.id), title: target.title,
    reason, brief: selected.reverse().map(item => item.rule.line).join("\n"),
    evidence: [...evidence].slice(0, 12),
  } satisfies ProactiveSuggestion;
}

function canReuse(item: Target, draft: ProactiveSuggestion, sample: ProactiveSample) {
  const kind = draft.kind === "calculator" ? "tool" : draft.kind;
  if (item.kind !== kind) return false;
  const automation = kind === "schedule" || kind === "watcher";
  if (item.enabled === false && !automation) return false;
  if (automation && item.projectId !== sample.projectId) return false;
  if (kind === "partner" && sample.agentId === item.id) return false;
  if (kind === "shortcut" && sample.shortcutId) return false;
  if (kind === "tool" && sample.toolId) return false;
  const words = label(item);
  if (keyText(item.title) === keyText(draft.title)) return true;
  if (kind === "tool") {
    if (draft.slug && item.slug === draft.slug) return true;
    if (draft.slug === "profit") return /(?:利润|毛利)计算|\bprofit (?:calc|estimat)/i.test(words);
    if (draft.slug === "discount-price") return /折扣计算|\bdiscount calc/i.test(words);
    if (draft.slug === "dedupe-lines") return /(?:文本|行|逐行).*去重|去重.*(?:行|文本)|duplicate lines|dedup\w* lines/i.test(words);
    if (draft.slug === "pretty-json") return /json/i.test(words) && /格式化|美化|pretty|format/i.test(words);
    const pair = describe(sample).conversion;
    if (pair) {
      const title = words.toUpperCase();
      return title.includes(pair.from) && title.indexOf(pair.from) < title.indexOf(pair.to);
    }
    return false;
  }
  const subject = domainFor(draft.title);
  if (!subject || !subject.match.test(words)) return false;
  if (kind === "partner" || kind === "skill") return true;
  const operation = actionFor(words);
  const goal = actionFor(sample.text);
  if (!operation && goal && kind === "shortcut" && subject.id === "meeting" && ["summary","organize","draft"].includes(goal[0])) {
    return workProducts[0].test(words) && workProducts[0].test(sample.text);
  }
  return !!operation && !!goal && (operation[0] === goal[0] ||
    (subject.id === "meeting" && ["summary","organize","draft"].includes(operation[0])
      && ["summary","organize","draft"].includes(goal[0])));
}

function reuse(input: ProactiveInput, available: Target[]) {
  if (input.current.shortcutId) return;
  // Ask the existing C1 gates whether the work is valuable enough in the first
  // place, then try to direct it to one existing resource without creating one.
  const draft = detectProactive({ ...input, resources: [] });
  if (!draft) return;
  if (draft.kind === "partner" && available.some(item => item.kind === "partner" && item.id === input.current.agentId
      && domainFor(draft.title)?.match.test(label(item)))) return;
  const matches = byScope(available.filter(item => canReuse(item, draft, input.current)), input.current.projectId);
  if (matches.length !== 1) return;
  const item = matches[0];
  const en = input.locale?.startsWith("en");
  const reason = item.kind === "schedule" || item.kind === "watcher"
    ? item.enabled === false
      ? (en ? "A similar rule is paused. You can review it without enabling it." : "已有相近规则处于暂停状态，可以先查看设置。")
      : (en ? "Review the existing rule to avoid duplicate reminders." : "已有相近的规则，可以先查看，避免重复提醒。")
    : en ? "You can use this again next time." : "下次可以直接使用，无需重新配置。";
  return {
    kind: item.kind, intent: "reuse", existingId: item.id,
    key: "reuse:" + opaque(item.kind, item.id), title: item.title, reason,
    brief: "", evidence: draft.evidence,
  } satisfies ProactiveSuggestion;
}

export function detectProactiveRefinement(input: ProactiveInput): ProactiveSuggestion | undefined {
  const available = input.resources.filter(r => !r.projectId || r.projectId === input.current.projectId);
  if (!available.length) return;
  const current = observation(input.current, available);
  if (current) return revision(input, current, available);
  return reuse(input, available);
}
