import { applyPlaybookVariables, extractPlaybookVariables } from "./composer-commands.ts";
import { isAdjustment } from "./proactive-refine-rules.ts";
import { domainFor } from "./proactive-detect-work.ts";
import type { ProactiveInput, ProactiveResource, ProactiveSample } from "./proactive-types.ts";

type Pattern = {
  resource: ProactiveResource;
  parts: string[];
  empty: string;
  identifiable: boolean;
};
type Origin = {
  at: number;
  rootId: string;
  agentId?: string;
  subject: string;
  shortcutId?: string;
  ambiguous?: boolean;
};

// Launcher, task and chat keep the rendered instruction, not a copy of its
// shortcut. Use the actual renderer to get literal boundaries, never treat an
// input slot as a regular expression, and never keep a value from a slot.
function pattern(resource: ProactiveResource): Pattern | undefined {
  if (resource.kind !== "shortcut" || !resource.input?.trim() || resource.enabled === false) return;
  const marker = "\u001f";
  if (resource.input.includes(marker)) return;
  const template = resource.input.replace(/\r\n/g,"\n");
  const vars = extractPlaybookVariables(template);
  const values = Object.fromEntries(vars.map(name => [name, marker]));
  const parts = applyPlaybookVariables(template, values).split(marker);
  const literal = parts.join("").replace(/[^\p{L}\p{N}]/gu,"");
  if (!literal) return;
  // "Translate {{input}}" and similarly short prompts are not reliable
  // attribution. Suppress their rendered material without picking a target.
  const identifiable = literal.replace(/\p{Script=Han}/gu, "xx").length >= 10;
  // A single letter or word directly adjacent to a wildcard would match
  // unrelated messages, e.g. "a{{input}}" matching "add a deadline".
  if (!identifiable && vars.length && !parts.some(s => /[^\p{L}\p{N}]/u.test(s))) return;
  return { resource, parts, identifiable, empty:applyPlaybookVariables(template,{}) };
}

function matches(text: string, { parts, empty }: Pattern) {
  // Attachments can provide all the material, leaving text slots empty.
  if (text === empty) return true;
  if (!text.startsWith(parts[0])) return false;
  if (parts.length === 1) return text.startsWith(parts[0]+"\n\n");
  const suffix = parts[parts.length-1];
  let offset = parts[0].length;
  for (let i=1; i<parts.length-1; i++) {
    const index = text.indexOf(parts[i],offset);
    if (index < 0) return false;
    offset = index + parts[i].length;
  }
  // Named slots can be followed by separately selected text.
  return (text.endsWith(suffix) && offset <= text.length-suffix.length)
    || text.indexOf(suffix+"\n\n",offset) >= 0;
}

function subject(text: string) {
  return text.split(/[\r\n。！？!?：:]/,1)[0].trim().slice(0,240);
}

/** Resolve each follow-up against its own root before comparing independent
 * examples. Neither an old successful reply nor rendered material is a user
 * correction. The input and agent-facing transcript remain untouched. */
export function withOrigins(
  input: ProactiveInput,
  onShortcutUsed?: (shortcutId: string) => void,
): ProactiveInput | undefined {
  const { current } = input;
  const patterns = input.resources
    .filter(r => !r.projectId || r.projectId === current.projectId)
    .map(pattern).filter((item): item is Pattern => !!item);
  const seen = new Set<string>([current.id]);
  const history = input.history.filter(s => {
    if (seen.has(s.id) || s.projectId !== current.projectId || s.at > current.at) return false;
    seen.add(s.id);
    return true;
  }).sort((a,b) => a.at-b.at || Number(b.id===b.taskId)-Number(a.id===a.taskId));
  const roots = new Map<string, Origin>();
  function resolve(sample: ProactiveSample): ProactiveSample | undefined {
    const conversation = sample.conversationId;
    const key = conversation ? "chat:"+conversation : sample.taskId ? "task:"+sample.taskId : undefined;
    const prior = key && roots.get(key);
    const text = sample.text.trim().replace(/\r\n/g,"\n");
    const candidates = sample.toolId ? [] : patterns.filter(p => matches(text,p));
    if (candidates.length) {
      const candidate = candidates[0];
      const linked = candidates.length === 1 && candidate.identifiable
        && (!candidate.resource.agentId || candidate.resource.agentId === sample.agentId)
        ? candidate.resource : undefined;
      if (key) roots.set(key, {
        rootId: sample.taskId || sample.id, at:sample.at, agentId:sample.agentId,
        subject: linked?.title.slice(0,240) ?? "", shortcutId:linked?.id, ambiguous:!linked,
      });
      if (sample === current && linked) onShortcutUsed?.(linked.id);
      // Do not mine reminder text, contractual terms or other input examples
      // from inside a shortcut for permanent changes.
      return;
    }
    const related = prior && prior.agentId === sample.agentId
      && (!conversation || sample.at-prior.at <= 30*60_000);
    const nextDomain = domainFor(text);
    const prevDomain = prior && domainFor(prior.subject);
    if (prior && related && !sample.toolId && !/^[/@]/.test(text) && isAdjustment(text)
        && !(prevDomain && nextDomain && prevDomain.id !== nextDomain.id)) {
      if (prior.ambiguous) return;
      prior.at = sample.at;
      return {
        ...sample, context:prior.subject, correction:true,
        ...(prior.shortcutId ? {shortcutId:prior.shortcutId, taskId:prior.rootId} : {}),
      };
    }
    if (key) roots.set(key, {
      rootId:sample.taskId || sample.id, at:sample.at,
      agentId:sample.agentId, subject:subject(text),
    });
    return sample;
  }
  const prior = history.map(s => resolve(s) ?? {
    // Preserve a conversation boundary, e.g. for the live calculator, while
    // stripping material, filenames and any model-generated content.
    id:s.id, text:"", at:s.at, taskId:s.taskId, conversationId:s.conversationId,
    channelId:s.channelId, projectId:s.projectId, agentId:s.agentId,
  });
  const resolved = resolve(current);
  if (!resolved) return;
  return {...input, current:resolved, history:prior};
}
