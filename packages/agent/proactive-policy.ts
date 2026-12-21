import { createHash } from "node:crypto";
import type { ProactiveKind } from "./proactive-types.ts";

// Keep one compact, local feedback ledger per account and workspace. No message
// text, client names, prompts, document IDs or sample values are recorded here.
export type HelpMode = "off" | "smart" | "prepare";
type Reaction = "shown" | "tried" | "collapsed" | "later" | "never" | "saved";
type Impression = {
  id:string; topic:string; kind:ProactiveKind | "trigger"; at:number; action:Reaction;
  intent?: "reuse" | "revise";
  target?: string;
  comparedAt?: number;
  appliedAt?: number;
  appliedRevision?: string;
  appliedConfig?: string;
  restoredAt?: number;
  dismissedAt?: number;
  manual?: boolean;
  usedAt?: number;
};
export interface HelpPreferences {
  mode: HelpMode;
  recent: Impression[];
  muted: string[];
  triggerAfter?: number;
}
export const day = 86_400_000;
export const opaque = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0,32);

export function readPreferences(input: HelpPreferences | null, now: number): HelpPreferences {
  return {
    mode: input?.mode === "off" || input?.mode === "prepare" ? input.mode : "smart",
    recent: Array.isArray(input?.recent) ? input.recent.filter(r => r && r.at > now - 60*day).slice(-96) : [],
    ...(input?.triggerAfter ? {triggerAfter:input.triggerAfter} : {}),
    muted: Array.isArray(input?.muted) ? input.muted.slice(-128) : [],
  };
}

export function mayOffer(prefs: HelpPreferences, opportunity: Pick<Impression,"topic"|"id"|"kind"|"manual">, now: number) {
  const {topic, id, kind} = opportunity;
  if (prefs.mode === "off" || prefs.muted.includes(topic)) return false;
  const matching = prefs.recent.filter(r => r.topic === topic);
  const previous = matching.at(-1);
  if (previous?.action === "never") return false;
  if (previous?.action === "later" && now - (previous.dismissedAt ?? previous.at) < 14*day) return false;
  if (previous?.action === "saved" && now - previous.at < 30*day) return false;
  // An intentional visit to rule settings is not an unsolicited impression.
  if (kind==="trigger" && opportunity.manual) return true;
  // Re-rendering the same result must not create a new impression.
  if (previous?.id === id && previous.intent === "reuse" && previous.action === "tried") return false;
  if (previous?.id === id) return previous.action === "shown" || previous.action === "tried" || previous.action === "collapsed";
  // Active calculations are part of this conversation. They do not consume the
  // unsolicited suggestion budget. Explicit refusals above are still respected.
  if (kind === "calculator") return true;
  if (previous && (now - previous.at < (previous.action === "shown" ? 7 : 2)*day)) return false;
  const unanswered = matching.slice(-2);
  if (unanswered.length === 2 && unanswered.every(r => r.action === "shown" || r.action === "later")
      && now - unanswered[1].at < 30*day) return false;
  const prompts = prefs.recent.filter(r => !r.manual && r.kind !== "calculator" && now - r.at < day);
  const relaxed = prefs.mode === "prepare";
  return prompts.length < (relaxed ? 4 : 2) && !prompts.some(r => now - r.at < (relaxed ? 10 : 30)*60_000);
}

export function recordReaction(prefs: HelpPreferences, event: Impression): boolean {
  const existing = prefs.recent.find(r => r.id === event.id);
  if (existing) {
    if (existing.action === event.action) return true;
    if (existing.action === "never" || existing.action === "saved" || existing.action === "later") return false;
    if (event.action === "shown") return true;
    // A suggestion can be dismissed days later from its rule. Keep the original
    // impression time for the shared daily limit and start snoozing on the click.
    if (event.action === "later") existing.dismissedAt = event.at;
    existing.action = event.action;
  } else {
    if (!mayOffer(prefs, event, event.at)) return false;
    prefs.recent.push(event);
    prefs.recent = prefs.recent.slice(-96);
  }
  if (event.action === "never") prefs.muted = [...new Set([...prefs.muted,event.topic])].slice(-128);
  return true;
}
